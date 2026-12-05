import { type Schedule, shouldBeOn } from "../shared/schedule";
import type { MatterEvent } from "../shared/types";
import type { MatterService } from "./matter/service";

const TICK_MS = 30_000;

/** One endpoint the current edge still has to reach. */
interface Job {
    deviceId: string;
    name: string;
    endpoint: number;
    on: boolean;
    /** Set once an attempt failed, so the log says so once and reports the late success. */
    failed?: boolean;
}

/**
 * Switches the lamps at the edges of the daily window.
 *
 * Deliberately edge-triggered rather than continuous: switching on every tick would override
 * anyone who reached for the toggle in the middle of the evening. The only exception is the
 * first evaluation after start, so that booting the machine inside the window still lights the
 * room — and so that booting before it leaves the lamps alone until the hour arrives.
 *
 * A lamp that cannot be reached at the edge is not given up on: its switch stays pending until it
 * comes back, and is retried the moment it reconnects and on every tick, until the next edge
 * replaces it. Without that, a lamp that drops off the network for a minute around the switching
 * time stays dark all evening. This is also the normal case at startup, where the first edge is
 * evaluated before any lamp has finished connecting.
 */
export class Scheduler {
    #timer?: ReturnType<typeof setInterval>;
    #lastState?: boolean;
    #schedule: Schedule;
    /** Keyed by device and endpoint, so a new edge replaces whatever the last one left undone. */
    #pending = new Map<string, Job>();
    #inFlight = new Set<string>();

    constructor(
        private readonly service: MatterService,
        schedule: Schedule,
        private readonly log: (message: string) => void,
    ) {
        this.#schedule = schedule;
        service.on("event", this.#onEvent);
    }

    start() {
        this.stop();
        this.#lastState = undefined;
        this.#timer = setInterval(() => void this.#tick(), TICK_MS);
        void this.#tick();
    }

    stop() {
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = undefined;
        this.#pending.clear();
    }

    /** Re-evaluate against a changed schedule without treating it as a fresh start. */
    update(schedule: Schedule) {
        this.#schedule = schedule;
        if (!schedule.enabled) {
            this.#lastState = undefined;
            this.#pending.clear();
            return;
        }
        void this.#tick();
    }

    async #tick() {
        if (!this.#schedule.enabled) return;

        const wanted = shouldBeOn(this.#schedule, new Date());
        if (wanted === this.#lastState) {
            if (this.#pending.size) await this.#flush();
            return;
        }

        const first = this.#lastState === undefined;
        this.#lastState = wanted;

        // On the very first evaluation, only act when the lamps should be on. Switching
        // everything off merely because the app started at noon would be presumptuous.
        if (first && !wanted) return;

        this.log(`switching ${wanted ? "on" : "off"}`);
        await this.#applyToAll(wanted);
    }

    /** A device that reconnects gets its pending switch at once rather than at the next tick. */
    #onEvent = (event: MatterEvent) => {
        if (event.type !== "device" || !event.device.online) return;
        if ([...this.#pending.values()].some(job => job.deviceId === event.device.id)) void this.#flush();
    };

    /** Drive every controllable endpoint the fabric knows about. */
    async #applyToAll(on: boolean) {
        this.#pending.clear();
        for (const device of this.service.listDevices()) {
            for (const endpoint of device.endpoints) {
                if (!endpoint.capabilities.onOff) continue;
                this.#pending.set(`${device.id}/${endpoint.number}`, {
                    deviceId: device.id,
                    name: device.name,
                    endpoint: endpoint.number,
                    on,
                });
            }
        }
        await this.#flush();
    }

    async #flush() {
        await Promise.allSettled([...this.#pending].map(([key, job]) => this.#attempt(key, job)));
    }

    async #attempt(key: string, job: Job) {
        // An attempt can wait a long time for a connection; a second one would only queue behind it.
        if (this.#inFlight.has(key)) return;
        this.#inFlight.add(key);
        try {
            await this.service.setOnOff(job.deviceId, job.endpoint, job.on);
            if (this.#pending.get(key) === job) this.#pending.delete(key);
            if (job.failed) this.log(`${job.name} is back, switched ${job.on ? "on" : "off"} late`);
        } catch (e) {
            if (!job.failed) {
                this.log(`${job.name} did not respond (${(e as Error)?.message ?? e}); retrying until it is back`);
            }
            job.failed = true;
        } finally {
            this.#inFlight.delete(key);
        }

        // A newer edge replaced this job while it was running.
        const current = this.#pending.get(key);
        if (current && current !== job) await this.#attempt(key, current);
    }
}
