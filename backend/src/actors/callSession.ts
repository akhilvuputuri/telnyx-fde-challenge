// CallSession actor: per-conversation state — which parcel this call has
// verified, and the (single) escalation ticket, if any. The conversation id
// (from the MCP request's params._meta.telnyx_conversation_id) is the actor
// name, so verification can never be forged by the model.

import { StatefulActor } from "@telnyx/edge-runtime";
import { randomBytes } from "node:crypto";

export const SESSION_STATE_KEY = "state";

export interface SessionState {
  conversation_id: string;
  verified_parcel: string | null;
  verified_at: number | null;
  ticket_id: string | null;
  created_at: number;
}

export function emptySession(conversationId: string, now: number): SessionState {
  return {
    conversation_id: conversationId,
    verified_parcel: null,
    verified_at: null,
    ticket_id: null,
    created_at: now,
  };
}

export function applyRecordVerified(
  state: SessionState,
  tracking: string,
  now: number,
): SessionState {
  return { ...state, verified_parcel: tracking, verified_at: now };
}

export function newTicketId(): string {
  return `T-${randomBytes(4).toString("hex")}`;
}

export class CallSession extends StatefulActor {
  private async load(now: number): Promise<SessionState> {
    const existing = await this.ctx.storage.get<SessionState>(SESSION_STATE_KEY);
    if (existing !== undefined && existing !== null) return existing;
    return emptySession(this.ctx.id, now);
  }

  async recordVerifiedParcel(
    tracking: string,
    now: number,
  ): Promise<{ recorded: true }> {
    const state = await this.load(now);
    await this.ctx.storage.put(
      SESSION_STATE_KEY,
      applyRecordVerified(state, tracking, now),
    );
    return { recorded: true };
  }

  async isVerifiedForParcel(tracking: string): Promise<boolean> {
    const state = await this.load(Date.now());
    return state.verified_parcel === tracking;
  }

  // One ticket per conversation: repeating the call returns the same id.
  async ensureTicket(now: number): Promise<{ ticket_id: string; created: boolean }> {
    const state = await this.load(now);
    if (state.ticket_id !== null) {
      return { ticket_id: state.ticket_id, created: false };
    }
    const ticketId = newTicketId();
    await this.ctx.storage.put(SESSION_STATE_KEY, {
      ...state,
      ticket_id: ticketId,
    });
    return { ticket_id: ticketId, created: true };
  }
}
