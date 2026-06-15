import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SessionService } from '../session/session.service';
import { LlmService } from '../llm/llm.service';
import { Attachment, StartSessionDto } from './dto';

@Injectable()
export class ChatService implements OnModuleInit {
  private readonly log = new Logger(ChatService.name);

  constructor(
    private readonly sessions: SessionService,
    private readonly llm: LlmService,
  ) {}

  onModuleInit() {
    const nudgeMin = Number(process.env.SESSION_IDLE_NUDGE_MINUTES ?? 5);
    const closeMin = Number(process.env.SESSION_CLOSE_MINUTES ?? 10);

    setInterval(() => {
      for (const s of this.sessions.idleSessions(closeMin)) {
        this.log.log(`[${s.id}] idle ${closeMin}m — closing`);
        this.sessions.close(s.id);
      }
      for (const s of this.sessions.idleSessions(nudgeMin)) {
        // Naive idempotency: only nudge if the last assistant turn isn't already a nudge
        const last = s.transcript[s.transcript.length - 1];
        if (last?.role === 'assistant' && last.content.startsWith('Are you still there')) continue;
        this.sessions.append(s.id, {
          role: 'assistant',
          content:
            'Are you still there? I can wait — or if you have your ticket number, I can share its current status.',
        });
      }
    }, 60_000).unref();
  }

  start(dto: StartSessionDto) {
    const session = this.sessions.create(dto.channel, {
      customerName: dto.prefillName,
      mobile: dto.prefillMobile,
      chargerSerial: dto.prefillChargerSerial,
      chargerModel: dto.prefillChargerModel,
    });
    // Seed the opening assistant turn synchronously — first /message call will
    // generate it via the LLM. We just return the session id here.
    return { sessionId: session.id, channel: session.channel };
  }

  async sendStream(
    sessionId: string,
    message: string,
    onChunk: (text: string) => void,
    attachments?: Attachment[],
  ) {
    const attachmentNote = attachments?.length
      ? ` [Attached: ${attachments.map((a) => a.name).join(', ')}]`
      : '';
    this.sessions.append(sessionId, { role: 'user', content: message + attachmentNote });

    const { closed } = await this.llm.respondStream(sessionId, onChunk, attachments);

    const s = this.sessions.get(sessionId);
    const chargerOptions =
      !s.slots.chargerSerial && s.slots.chargers && s.slots.chargers.length > 1
        ? s.slots.chargers
        : undefined;

    // Tell the frontend which input mode to enforce next.
    // If mobile is already known (pre-filled from Spin App or captured from CRM),
    // skip the turn-count gate and go straight to serial hint if needed.
    // Otherwise wait for ≥2 user turns (name exchange) before switching to mobile mode.
    const userTurnCount = s.transcript.filter((m) => m.role === 'user').length;
    const inputHint: 'mobile' | 'serial' | null = s.slots.mobile
      ? !s.slots.chargerSerial ? 'serial' : null
      : userTurnCount < 2
        ? null
        : 'mobile';

    const ticketId = s.slots.ticketId;
    return { sessionId, closed, ticketId, chargerOptions, inputHint };
  }

  history(sessionId: string) {
    const s = this.sessions.get(sessionId);
    return { sessionId: s.id, transcript: s.transcript, slots: s.slots };
  }
}
