/**
 * KilatJS WebSocket Rooms, Pub/Sub & Presence Hub.
 * Zero external dependencies.
 */

export type SendFn = (data: string | Uint8Array | ArrayBuffer) => unknown;

export interface PresenceEntry<TMeta = Record<string, any>> {
    clientId: string;
    meta: TMeta;
    joinedAt: number;
}

interface RoomMember<TMeta = Record<string, any>> {
    clientId: string;
    meta: TMeta;
    joinedAt: number;
    sendFn: SendFn;
}

export type RoomSubscriber<TMeta = Record<string, any>> = (
    event: {
        type: "join" | "leave" | "message";
        room: string;
        clientId: string;
        meta?: TMeta;
        data?: unknown;
    }
) => void;

/**
 * RoomHub manages WebSocket rooms, fan-out broadcasting, pub/sub listeners, and live presence.
 */
export class RoomHub<TMeta = Record<string, any>> {
    private rooms = new Map<string, Map<string, RoomMember<TMeta>>>();
    private clientRooms = new Map<string, Set<string>>();
    private subscribers = new Map<string, Set<RoomSubscriber<TMeta>>>();

    join(
        room: string,
        clientId: string,
        meta: TMeta = {} as TMeta,
        sendFn: SendFn = () => {}
    ): PresenceEntry<TMeta> {
        let members = this.rooms.get(room);
        if (!members) {
            members = new Map();
            this.rooms.set(room, members);
        }

        const entry: RoomMember<TMeta> = {
            clientId,
            meta,
            joinedAt: Date.now(),
            sendFn,
        };
        members.set(clientId, entry);

        let cRooms = this.clientRooms.get(clientId);
        if (!cRooms) {
            cRooms = new Set();
            this.clientRooms.set(clientId, cRooms);
        }
        cRooms.add(room);

        this.notify(room, { type: "join", room, clientId, meta });
        return { clientId: entry.clientId, meta: entry.meta, joinedAt: entry.joinedAt };
    }

    leave(room: string, clientId: string): boolean {
        const members = this.rooms.get(room);
        if (!members) return false;
        const existing = members.get(clientId);
        if (!existing) return false;

        members.delete(clientId);
        if (members.size === 0) {
            this.rooms.delete(room);
        }

        const cRooms = this.clientRooms.get(clientId);
        if (cRooms) {
            cRooms.delete(room);
            if (cRooms.size === 0) {
                this.clientRooms.delete(clientId);
            }
        }

        this.notify(room, { type: "leave", room, clientId, meta: existing.meta });
        return true;
    }

    leaveAll(clientId: string): number {
        const cRooms = this.clientRooms.get(clientId);
        if (!cRooms) return 0;
        let count = 0;
        for (const room of Array.from(cRooms)) {
            if (this.leave(room, clientId)) count++;
        }
        return count;
    }

    broadcast(room: string, data: unknown, exceptClientId?: string): number {
        const members = this.rooms.get(room);
        if (!members) return 0;

        const payload: string | Uint8Array | ArrayBuffer =
            typeof data === "string" || data instanceof Uint8Array || data instanceof ArrayBuffer
                ? data
                : JSON.stringify(data);

        let delivered = 0;
        for (const [cid, member] of members.entries()) {
            if (exceptClientId !== undefined && cid === exceptClientId) {
                continue;
            }
            member.sendFn(payload);
            delivered++;
        }

        this.notify(room, {
            type: "message",
            room,
            clientId: exceptClientId ?? "server",
            data,
        });
        return delivered;
    }

    presence(room: string): PresenceEntry<TMeta>[] {
        const members = this.rooms.get(room);
        if (!members) return [];
        const list: PresenceEntry<TMeta>[] = [];
        for (const m of members.values()) {
            list.push({
                clientId: m.clientId,
                meta: m.meta,
                joinedAt: m.joinedAt,
            });
        }
        return list;
    }

    roomsOf(clientId: string): string[] {
        return Array.from(this.clientRooms.get(clientId) ?? []);
    }

    size(room: string): number {
        return this.rooms.get(room)?.size ?? 0;
    }

    subscribe(room: string, listener: RoomSubscriber<TMeta>): () => void {
        let subs = this.subscribers.get(room);
        if (!subs) {
            subs = new Set();
            this.subscribers.set(room, subs);
        }
        subs.add(listener);
        return () => {
            subs?.delete(listener);
            if (subs && subs.size === 0) {
                this.subscribers.delete(room);
            }
        };
    }

    private notify(
        room: string,
        event: {
            type: "join" | "leave" | "message";
            room: string;
            clientId: string;
            meta?: TMeta;
            data?: unknown;
        }
    ): void {
        const subs = this.subscribers.get(room);
        if (!subs) return;
        for (const fn of subs) {
            fn(event);
        }
    }
}
