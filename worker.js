
import { DurableObject } from "cloudflare:workers";

// TOKEN DATABASE
export class TokenDatabase extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    // Users
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        discord_id TEXT PRIMARY KEY,
        balance INTEGER NOT NULL DEFAULT 50,
        roblox_id TEXT UNIQUE,
        roblox_username TEXT
      )
    `);

    // YouTube rewards
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS youtube_rewards (
        discord_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        claimed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (discord_id, channel_id)
      )
    `);

    // Transaction history
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        discord_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        action TEXT NOT NULL,
        moderator_id TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        status: "online",
        message: "TokenBot database is ready!"
      });
    }

    return Response.json(
      { error: "Not found" },
      { status: 404 }
    );
  }
}

// MAIN WORKER
export default {
  async fetch(request, env) {
    const id = env.TOKEN_DB.idFromName("tokenbot-main");
    const stub = env.TOKEN_DB.get(id);

    return stub.fetch(request);
  }
};
