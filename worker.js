
import { DurableObject } from "cloudflare:workers";

// ==========================================
// TOKEN DATABASE
// ==========================================

export class TokenDatabase extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        discord_id TEXT PRIMARY KEY,
        balance INTEGER NOT NULL DEFAULT 50,
        roblox_id TEXT UNIQUE,
        roblox_username TEXT
      );

      CREATE TABLE IF NOT EXISTS youtube_rewards (
        discord_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        claimed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (discord_id, channel_id)
      );

      CREATE TABLE IF NOT EXISTS transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        discord_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        action TEXT NOT NULL,
        moderator_id TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
  }

  async fetch(request) {
    try {
      const { action, ...data } = await request.json();
      const sql = this.ctx.storage.sql;

      const account = (id) => {
        sql.exec(
          "INSERT OR IGNORE INTO users (discord_id) VALUES (?)",
          String(id)
        );
      };

      const balance = (id) => {
        account(id);
        return sql.exec(
          "SELECT balance FROM users WHERE discord_id = ?",
          String(id)
        ).one().balance;
      };

      if (action === "balance") {
        return Response.json({ balance: balance(data.user) });
      }

      if (action === "give") {
        account(data.user);

        sql.exec(
          "UPDATE users SET balance = balance + ? WHERE discord_id = ?",
          data.amount,
          String(data.user)
        );

        sql.exec(`
          INSERT INTO transactions
          (discord_id, amount, action, moderator_id)
          VALUES (?, ?, 'give', ?)
        `, String(data.user), data.amount, String(data.moderator));

        return Response.json({ balance: balance(data.user) });
      }

      if (action === "take") {
        const current = balance(data.user);

        if (current < data.amount) {
          return Response.json({ error: "INSUFFICIENT" });
        }

        sql.exec(
          "UPDATE users SET balance = balance - ? WHERE discord_id = ?",
          data.amount,
          String(data.user)
        );

        sql.exec(`
          INSERT INTO transactions
          (discord_id, amount, action, moderator_id)
          VALUES (?, ?, 'take', ?)
        `, String(data.user), data.amount, String(data.moderator));

        return Response.json({ balance: balance(data.user) });
      }

      if (action === "reset") {
        const old = balance(data.user);

        sql.exec(
          "UPDATE users SET balance = 50 WHERE discord_id = ?",
          String(data.user)
        );

        sql.exec(`
          INSERT INTO transactions
          (discord_id, amount, action, moderator_id)
          VALUES (?, ?, 'reset', ?)
        `, String(data.user), 50 - old, String(data.moderator));

        return Response.json({
          oldBalance: old,
          balance: 50
        });
      }

      if (action === "roblox") {
        return Response.json({
          username: sql.exec(
            "SELECT roblox_username FROM users WHERE discord_id = ?",
            String(data.user)
          ).toArray()[0]?.roblox_username ?? null
        });
      }

      return Response.json(
        { error: "Unknown database action" },
        { status: 400 }
      );
    } catch (error) {
      console.error("Database error:", error);
      return Response.json({ error: "Database error" }, { status: 500 });
    }
  }
}

// ==========================================
// DISCORD COMMANDS
// ==========================================

const USER = {
  type: 6,
  name: "user",
  description: "Select a Discord user",
  required: true
};

const AMOUNT = {
  type: 4,
  name: "amount",
  description: "Amount of tokens",
  required: true,
  min_value: 1,
  max_value: 2147483647
};

const COMMANDS = [
  { name: "ping", description: "Check if TokenBot is online" },
  { name: "tokenbalance", description: "Check your token balance" },
  { name: "tokenbal", description: "Check your token balance" },
  { name: "tb", description: "Check your token balance" },
  { name: "give", description: "Give tokens to a user", options: [USER, AMOUNT] },
  { name: "take", description: "Take tokens from a user", options: [USER, AMOUNT] },
  { name: "reset", description: "Reset a user's balance to 50", options: [USER] },
  { name: "tokenbalspect", description: "View a user's token balance", options: [USER] },
  { name: "tokenbalancespectation", description: "View a user's token balance", options: [USER] },
  { name: "tbs", description: "View a user's token balance", options: [USER] },
  {
    name: "requestbuy",
    description: "Request to buy a Roblox item",
    options: [{
      type: 3,
      name: "item",
      description: "Exact item name",
      required: true
    }]
  },
  { name: "youtubeverify", description: "Verify your YouTube subscriptions" },
  { name: "verifyroblox", description: "Verify your Roblox account" }
];

// ==========================================
// RESPONSE HELPERS
// ==========================================

function reply(content, ephemeral = false) {
  return Response.json({
    type: 4,
    data: {
      content,
      ...(ephemeral ? { flags: 64 } : {})
    }
  });
}

function getOption(options, name) {
  return options?.find(option => option.name === name)?.value;
}

function isModerator(interaction, env) {
  return Boolean(
    env.TOKEN_HANDLER_ROLE_ID &&
    (interaction.member?.roles ?? []).includes(env.TOKEN_HANDLER_ROLE_ID)
  );
}

async function database(env, action, data = {}) {
  const id = env.TOKEN_DB.idFromName("tokenbot-main");
  const stub = env.TOKEN_DB.get(id);

  const response = await stub.fetch("https://database.internal/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...data })
  });

  if (!response.ok) {
    throw new Error("Database request failed");
  }

  return response.json();
}

// ==========================================
// OWNER DM
// ==========================================

async function sendOwnerDM(env, message) {
  if (!env.DISCORD_BOT_TOKEN || !env.OWNER_ID) {
    throw new Error("Owner DM settings missing");
  }

  const headers = {
    Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
    "Content-Type": "application/json"
  };

  const channelResponse = await fetch(
    "https://discord.com/api/v10/users/@me/channels",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ recipient_id: env.OWNER_ID })
    }
  );

  if (!channelResponse.ok) {
    throw new Error("Could not create owner DM");
  }

  const channel = await channelResponse.json();

  const messageResponse = await fetch(
    `https://discord.com/api/v10/channels/${channel.id}/messages`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ content: message })
    }
  );

  if (!messageResponse.ok) {
    throw new Error("Could not send owner DM");
  }
}

// ==========================================
// COMMAND HANDLER
// ==========================================

async function handleCommand(interaction, env) {
  const name = interaction.data.name;
  const options = interaction.data.options ?? [];

  const userId = interaction.member?.user?.id ?? interaction.user?.id;
  const discordUsername =
    interaction.member?.user?.username ?? interaction.user?.username;

  const target = getOption(options, "user");
  const amount = getOption(options, "amount");

  if (name === "ping") {
    return reply("Pong! TokenBot is online!");
  }

  if (["tb", "tokenbal", "tokenbalance"].includes(name)) {
    const result = await database(env, "balance", { user: userId });
    return reply(`You have **${result.balance.toLocaleString()} tokens**!`);
  }

  const moderatorCommands = [
    "give", "take", "reset", "tbs",
    "tokenbalspect", "tokenbalancespectation"
  ];

  if (moderatorCommands.includes(name)) {
    if (!isModerator(interaction, env)) {
      return reply("You need the Token Handler role to use this command.", true);
    }

    if (["tbs", "tokenbalspect", "tokenbalancespectation"].includes(name)) {
      const result = await database(env, "balance", { user: target });
      return reply(
        `<@${target}> has **${result.balance.toLocaleString()} tokens**.`
      );
    }

    if (name === "give" || name === "take") {
      const result = await database(env, name, {
        user: target,
        amount,
        moderator: userId
      });

      if (result.error === "INSUFFICIENT") {
        return reply("That user does not have enough tokens.", true);
      }

      const verb = name === "give" ? "Gave" : "Took";

      return reply(
        `${verb} **${amount.toLocaleString()} tokens** ` +
        `${name === "give" ? "to" : "from"} <@${target}>.\n` +
        `Their new balance is **${result.balance.toLocaleString()} tokens**.`
      );
    }

    if (name === "reset") {
      const result = await database(env, "reset", {
        user: target,
        moderator: userId
      });

      return reply(
        `Reset <@${target}>'s balance.\n` +
        `Previous balance: **${result.oldBalance.toLocaleString()} tokens**\n` +
        `New balance: **50 tokens**.`
      );
    }
  }

  if (name === "requestbuy") {
    const result = await database(env, "roblox", { user: userId });

    if (!result.username) {
      return reply("You must verify your Roblox account first.", true);
    }

    const item = getOption(options, "item");

    await sendOwnerDM(
      env,
      `${discordUsername} with the Roblox username ${result.username} requested to buy ${item}`
    );

    return reply("Your purchase request has been sent!");
  }

  if (name === "verifyroblox") {
    return reply(
      "Roblox verification is not configured yet. Please try again later.",
      true
    );
  }

  if (name === "youtubeverify") {
    return reply(
      "YouTube verification is not configured yet. Please try again later.",
      true
    );
  }

  return reply("Unknown command.", true);
}

// ==========================================
// DISCORD SIGNATURE VERIFICATION
// ==========================================

function hexToBytes(hex) {
  if (
    typeof hex !== "string" ||
    hex.length === 0 ||
    hex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(hex)
  ) {
    throw new Error("Invalid hexadecimal value");
  }

  const bytes = new Uint8Array(hex.length / 2);

  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  return bytes;
}

async function verifyDiscordRequest(request, body, publicKey) {
  try {
    const signature = request.headers.get("X-Signature-Ed25519");
    const timestamp = request.headers.get("X-Signature-Timestamp");

    if (!signature || !timestamp || !publicKey) {
      return false;
    }

    const keyBytes = hexToBytes(publicKey);
    const signatureBytes = hexToBytes(signature);

    if (keyBytes.length !== 32 || signatureBytes.length !== 64) {
      return false;
    }

    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      signatureBytes,
      new TextEncoder().encode(timestamp + body)
    );
  } catch (error) {
    console.error("Signature verification error:", error);
    return false;
  }
}

// ==========================================
// MAIN WORKER
// ==========================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // HEALTH CHECK
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        status: "online",
        message: "TokenBot database is ready!"
      });
    }

    // COMMAND REGISTRATION
    if (request.method === "POST" && url.pathname === "/register") {
      if (
        !env.SETUP_SECRET ||
        request.headers.get("Authorization") !== `Bearer ${env.SETUP_SECRET}`
      ) {
        return new Response("Unauthorized", { status: 401 });
      }

      if (
        !env.DISCORD_APPLICATION_ID ||
        !env.DISCORD_BOT_TOKEN ||
        !env.GUILD_ID
      ) {
        return Response.json(
          { error: "Missing Discord registration settings" },
          { status: 500 }
        );
      }

      const response = await fetch(
        `https://discord.com/api/v10/applications/${env.DISCORD_APPLICATION_ID}/guilds/${env.GUILD_ID}/commands`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(COMMANDS)
        }
      );

      return new Response(await response.text(), {
        status: response.status,
        headers: { "Content-Type": "application/json" }
      });
    }

    // DISCORD INTERACTIONS ENDPOINT
    if (request.method === "POST" && url.pathname === "/") {
      const body = await request.text();

      const valid = await verifyDiscordRequest(
        request,
        body,
        env.DISCORD_PUBLIC_KEY
      );

      if (!valid) {
        return new Response("Invalid request signature", {
          status: 401
        });
      }

      let interaction;

      try {
        interaction = JSON.parse(body);
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }

      // DISCORD PING VERIFICATION
      if (interaction.type === 1) {
        return new Response('{"type":1}', {
          status: 200,
          headers: {
            "Content-Type": "application/json"
          }
        });
      }

      // SLASH COMMANDS
      if (interaction.type === 2) {
        try {
          return await handleCommand(interaction, env);
        } catch (error) {
          console.error("Command error:", error);
          return reply("Something went wrong. Please try again.", true);
        }
      }

      return reply("Unsupported interaction.", true);
    }

    return new Response("Not found", { status: 404 });
  }
};
