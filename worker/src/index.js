import { DurableObject } from "cloudflare:workers";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/ws" || url.pathname === "/pc") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }

      if (url.pathname === "/pc") {
        if (!env.RELAY_SECRET) {
          return new Response("RELAY_SECRET not configured", { status: 500 });
        }
        const provided = request.headers.get("x-relay-secret") || "";
        if (provided !== env.RELAY_SECRET) {
          return new Response("Unauthorized", { status: 401 });
        }
      }

      const id = env.RELAY.idFromName("primary");
      const stub = env.RELAY.get(id);
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};

export class RelayRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (url.pathname === "/pc") {
      // Close any previous stale PC host socket
      for (const ws of this.ctx.getWebSockets()) {
        const att = ws.deserializeAttachment() || {};
        if (att.role === "pc") {
          try {
            ws.close(1000, "Replaced by new PC connection");
          } catch {}
        }
      }
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ role: "pc" });
    } else {
      const cid = crypto.randomUUID();
      const ip = request.headers.get("cf-connecting-ip") || "unknown";
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ role: "mobile", cid, ip, authed: false });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const att = ws.deserializeAttachment() || {};

    if (att.role === "pc") {
      // Binary JPEG frame -> broadcast to all authenticated mobile sockets
      if (typeof message !== "string") {
        for (const mWs of this.ctx.getWebSockets()) {
          const mAtt = mWs.deserializeAttachment() || {};
          if (mAtt.role === "mobile" && mAtt.authed) {
            try {
              mWs.send(message);
            } catch {}
          }
        }
        return;
      }

      let envelope;
      try {
        envelope = JSON.parse(message);
      } catch {
        return;
      }

      // Directed message to a specific mobile client
      if (envelope && envelope.__cid && envelope.data !== undefined) {
        for (const mWs of this.ctx.getWebSockets()) {
          const mAtt = mWs.deserializeAttachment() || {};
          if (mAtt.role === "mobile" && mAtt.cid === envelope.__cid) {
            if (envelope.data.status === "auth_ok") {
              mAtt.authed = true;
              mWs.serializeAttachment(mAtt);
            } else if (envelope.data.status === "auth_fail") {
              mAtt.authed = false;
              mWs.serializeAttachment(mAtt);
            }
            try {
              mWs.send(JSON.stringify(envelope.data));
            } catch {}
            break;
          }
        }
        return;
      }

      // Broadcast JSON (e.g. sys_stats) to all authenticated mobile clients
      for (const mWs of this.ctx.getWebSockets()) {
        const mAtt = mWs.deserializeAttachment() || {};
        if (mAtt.role === "mobile" && mAtt.authed) {
          try {
            mWs.send(message);
          } catch {}
        }
      }
      return;
    }

    if (att.role === "mobile") {
      if (typeof message !== "string") return;

      let parsed;
      try {
        parsed = JSON.parse(message);
      } catch {
        return;
      }

      if (!att.authed && parsed.type !== "auth") {
        try {
          ws.send(JSON.stringify({ status: "auth_required" }));
        } catch {}
        return;
      }

      const pcWs = this.ctx
        .getWebSockets()
        .find((s) => (s.deserializeAttachment() || {}).role === "pc");

      if (!pcWs) {
        try {
          ws.send(
            JSON.stringify({
              status: parsed.type === "auth" ? "auth_fail" : "pc_offline",
              msg: "পিসি বর্তমানে অফলাইনে আছে",
            })
          );
        } catch {}
        return;
      }

      try {
        pcWs.send(JSON.stringify({ __cid: att.cid, __ip: att.ip || "unknown", data: parsed }));
      } catch {}
    }
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment() || {};
    if (att.role === "mobile") {
      const pcWs = this.ctx
        .getWebSockets()
        .find((s) => (s.deserializeAttachment() || {}).role === "pc");
      if (pcWs) {
        try {
          pcWs.send(JSON.stringify({ __cid: att.cid, closed: true }));
        } catch {}
      }
    }
  }

  async webSocketError(ws) {
    try {
      ws.close(1011, "WebSocket error");
    } catch {}
  }
}
