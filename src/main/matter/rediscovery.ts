import { DnsCodec, DnsMessageType, type DnsRecord, DnsRecordClass, DnsRecordType, type DnssdNames } from "@matter/main";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

const MDNS_GROUP_IPV6 = "ff02::fb";
const MDNS_GROUP_IPV4 = "224.0.0.251";
const MDNS_PORT = 5353;
const MATTER_SERVICE = "_matter._tcp.local";

/** How long one lookup listens. Measured replies arrive well within a second. */
const REPLY_WINDOW_MS = 1500;

export interface RediscoveryResult {
    /** Devices that answered: as good as a ping, and it comes with the current addresses. */
    replies: number;
    /** Records handed to matter.js, which are only those belonging to devices it is looking for. */
    installed: number;
}

interface Adapter {
    /** Zone of the link-local address: Windows names zones by interface index, everything else by name. */
    zone?: string;
    /** An IPv4 address of the adapter, which is how an IPv4 multicast is made to leave through it. */
    ipv4?: string;
}

/** Every adapter that can carry a link-scoped multicast, in either family. */
function adapters(): Adapter[] {
    const result: Adapter[] = [];
    for (const [name, addresses] of Object.entries(networkInterfaces())) {
        const adapter: Adapter = {};
        for (const address of addresses ?? []) {
            if (address.internal) continue;
            if (address.family === "IPv6" && address.address.startsWith("fe80:")) {
                adapter.zone ??= process.platform === "win32" ? String(address.scopeid) : name;
            } else if (address.family === "IPv4") {
                adapter.ipv4 ??= address.address;
            }
        }
        if (adapter.zone || adapter.ipv4) result.push(adapter);
    }
    return result;
}

/**
 * Ask one adapter who offers Matter, from a throwaway port, in one address family. Resolves with
 * every record received.
 *
 * An IPv6 group address carries the adapter in its zone. IPv4 has no such thing, so the socket is
 * bound to the adapter's address instead — left to itself, Windows sends IPv4 multicast out of the
 * adapter with the lowest metric, which on a machine with Tailscale is the tunnel.
 */
function ask(family: "udp4" | "udp6", adapter: string): Promise<DnsRecord<any>[]> {
    const query = DnsCodec.encode({
        transactionId: 0,
        messageType: DnsMessageType.Query,
        queries: [{ name: MATTER_SERVICE, recordClass: DnsRecordClass.IN, recordType: DnsRecordType.PTR }],
        answers: [],
        authorities: [],
        additionalRecords: [],
    });

    return new Promise(resolve => {
        const records: DnsRecord<any>[] = [];
        const socket = createSocket(family);
        const finish = () => {
            try {
                socket.close();
            } catch {
                /* already closing */
            }
            resolve(records);
        };

        socket.on("error", finish);
        socket.on("message", bytes => {
            const message = DnsCodec.decode(bytes);
            if (message) records.push(...message.answers, ...message.additionalRecords);
        });
        setTimeout(finish, REPLY_WINDOW_MS);

        if (family === "udp6") {
            socket.send(query, MDNS_PORT, `${MDNS_GROUP_IPV6}%${adapter}`);
        } else {
            socket.bind(0, adapter, () => {
                socket.setMulticastInterface(adapter);
                socket.send(query, MDNS_PORT, MDNS_GROUP_IPV4);
            });
        }
    });
}

/**
 * Hand records to matter.js as if they had come in on its own mDNS socket.
 *
 * Only names something is already waiting for are accepted, and a device's address records become
 * relevant only once its service record has named that host — hence the repeated passes. The zone
 * is the adapter's, whichever family the answer came in on: an IPv4 answer lists the device's
 * link-local IPv6 address too, and that is unusable without it.
 */
function install(names: DnssdNames, records: DnsRecord<any>[], zone: string | undefined): number {
    const pending = new Set(records);
    let installed = 0;
    let before: number;
    do {
        before = pending.size;
        for (const record of pending) {
            if (!names.has(record.name)) continue;
            names.get(record.name).installRecord(record, { sourceIntf: zone });
            pending.delete(record);
            installed++;
        }
    } while (pending.size < before);
    return installed;
}

/**
 * Find Matter devices with a query matter.js does not send, and feed the answers into its cache.
 *
 * matter.js asks for answers by multicast, and from the LEDVANCE/Tuya lamps those never arrived in
 * testing: 15 seconds of its own active discovery found nothing. Answers sent back by unicast do
 * arrive, and a query from any port but 5353 gets one (RFC 6762 calls that a legacy unicast
 * query). A controller left to its own queries therefore never learns a lamp's address and lives
 * off the last one that worked — fine until that one dies. The stored address is usually
 * link-local, so it carries a Windows interface index, and that index changes when Windows
 * re-enumerates the adapter: the lamp is perfectly reachable, just not at `%22` any more.
 *
 * Both families are asked because the lamps do not reliably answer in either. In November they
 * answered over IPv6; after being switched off and on in December they answered only over IPv4,
 * while still answering pings over IPv6.
 *
 * Installing the records rather than connecting ourselves leaves all of the decisions with
 * matter.js: it retires the dead address, connects to the new one and stores whichever worked.
 */
export async function rediscover(names: DnssdNames): Promise<RediscoveryResult> {
    const devices = new Set<string>();
    let installed = 0;
    await Promise.all(
        adapters().flatMap(({ zone, ipv4 }) =>
            [zone && ask("udp6", zone), ipv4 && ask("udp4", ipv4)].map(async lookup => {
                const records = (await lookup) || [];
                for (const record of records) {
                    if (record.recordType === DnsRecordType.SRV) devices.add(String(record.value.target).toLowerCase());
                }
                installed += install(names, records, zone);
            }),
        ),
    );
    return { replies: devices.size, installed };
}
