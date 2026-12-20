
import { DurableObject } from "cloudflare:workers";

const ROBLOX_REDIRECT_URI =
  "https://tokenbot.imnotcrystalplayz.workers.dev/roblox/callback";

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

      CREATE TABLE IF NOT EXISTS oauth_pending (
        state TEXT PRIMARY KEY,
        discord_id TEXT NOT NULL,
        expected_username TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        expires_at INTEGER NOT NULL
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

      if (action === "give" || action === "take") {
        const current = balance(data.user);

        if (action === "take" && current < data.amount) {
          return Response.json({ error: "INSUFFICIENT" });
        }

        const operation =
          action === "give" ? "+" : "-";

        sql.exec(
          `UPDATE users SET balance = balance ${operation} ? WHERE discord_id = ?`,
          data.amount,
          String(data.user)
        );

        sql.exec(`
          INSERT INTO transactions
          (discord_id, amount, action, moderator_id)
          VALUES (?, ?, ?, ?)
        `,
          String(data.user),
          action === "give" ? data.amount : -data.amount,
          action,
          String(data.moderator)
        );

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
        const row = sql.exec(
          "SELECT roblox_id, roblox_username FROM users WHERE discord_id = ?",
          String(data.user)
        ).toArray()[0];

        return Response.json({
          id: row?.roblox_id ?? null,
          username: row?.roblox_username ?? null
        });
      }

      if (action === "create_oauth") {
        sql.exec(`
          INSERT INTO oauth_pending
          (state, discord_id, expected_username, code_verifier, expires_at)
          VALUES (?, ?, ?, ?, ?)
        `,
          data.state,
          String(data.discord_id),
          data.expected_username,
          data.code_verifier,
          data.expires_at
        );

        return Response.json({ success: true });
      }

      if (action === "get_oauth") {
        const pending = sql.exec(
          "SELECT * FROM oauth_pending WHERE state = ?",
          data.state
        ).toArray()[0];

        if (!pending) {
          return Response.json({ pending: null });
        }

        if (pending.expires_at < Date.now()) {
          sql.exec(
            "DELETE FROM oauth_pending WHERE state = ?",
            data.state
          );

          return Response.json({ pending: null });
        }

        return Response.json({ pending });
      }

      if (action === "delete_oauth") {
        sql.exec(
          "DELETE FROM oauth_pending WHERE state = ?",
          data.state
        );

        return Response.json({ success: true });
      }

      if (action === "complete_oauth") {
        const pending = sql.exec(
          "SELECT * FROM oauth_pending WHERE state = ?",
          data.state
        ).toArray()[0];

        if (!pending) {
          return Response.json({ error: "EXPIRED" });
        }

        sql.exec(
          "DELETE FROM oauth_pending WHERE state = ?",
          data.state
        );

        if (pending.expires_at < Date.now()) {
          return Response.json({ error: "EXPIRED" });
        }

        if (
          pending.expected_username.toLowerCase() !==
          String(data.username).toLowerCase()
        ) {
          return Response.json({ error: "USERNAME_MISMATCH" });
        }

        const existing = sql.exec(
          "SELECT discord_id FROM users WHERE roblox_id = ?",
          String(data.roblox_id)
        ).toArray()[0];

        if (
          existing &&
          existing.discord_id !== pending.discord_id
        ) {
          return Response.json({ error: "ALREADY_LINKED" });
        }

        account(pending.discord_id);

        try {
          sql.exec(`
            UPDATE users
            SET roblox_id = ?, roblox_username = ?
            WHERE discord_id = ?
          `,
            String(data.roblox_id),
            String(data.username),
            pending.discord_id
          );
        } catch {
          return Response.json({ error: "ALREADY_LINKED" });
        }

        return Response.json({
          success: true,
          username: data.username,
          roblox_id: data.roblox_id
        });
      }

      return Response.json(
        { error: "Unknown database action" },
        { status: 400 }
      );
    } catch (error) {
      console.error("Database error:", error);
      return Response.json(
        { error: "Database error" },
        { status: 500 }
      );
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

const ROBLOX_USERNAME = {
  type: 3,
  name: "username",
  description: "Your Roblox username",
  required: true,
  min_length: 3,
  max_length: 20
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

  { name: "robloxregister", description: "Link your Roblox account using OAuth", options: [ROBLOX_USERNAME] },
  { name: "rblxreg", description: "Link your Roblox account using OAuth", options: [ROBLOX_USERNAME] },

  { name: "youtubeverify", description: "Verify your YouTube subscriptions" }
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

function oauthReply(content, link) {
  return Response.json({
    type: 4,
    data: {
      content,
      flags: 64,
      components: [{
        type: 1,
        components: [{
          type: 2,
          style: 5,
          label: "Connect Roblox Account",
          url: link
        }]
      }]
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
// RANDOM VALUES / PKCE
// ==========================================

function base64url(bytes) {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function randomValue(length = 32) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

async function createCodeChallenge(verifier) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );

  return base64url(new Uint8Array(digest));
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
// ROBLOX REGISTRATION
// ==========================================

async function startRobloxRegistration(interaction, env, username) {
  if (!env.ROBLOX_CLIENT_ID || !env.ROBLOX_CLIENT_SECRET) {
    return reply("Roblox OAuth settings are missing.", true);
  }

  const discordId =
    interaction.member?.user?.id ?? interaction.user?.id;

  const state = randomValue(32);
  const verifier = randomValue(32);

  await database(env, "create_oauth", {
    state,
    discord_id: discordId,
    expected_username: username.trim(),
    code_verifier: verifier,
    expires_at: Date.now() + 10 * 60 * 1000
  });

  const startUrl = new URL(
    "https://tokenbot.imnotcrystalplayz.workers.dev/roblox/start"
  );

  startUrl.searchParams.set("state", state);

  return oauthReply(
    `You're registering **${username}**. Continue to Roblox to authorize your account. This link expires in 10 minutes.`,
    startUrl.toString()
  );
}

// ==========================================
// COMMAND HANDLER
// ==========================================

async function handleCommand(interaction, env) {
  const name = interaction.data.name;
  const options = interaction.data.options ?? [];

  const userId =
    interaction.member?.user?.id ?? interaction.user?.id;

  const discordUsername =
    interaction.member?.nick ??
    interaction.member?.user?.global_name ??
    interaction.user?.global_name ??
    interaction.user?.username ??
    "Unknown user";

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
    const roblox = await database(env, "roblox", { user: userId });

    if (!roblox.username) {
      return reply("You must register your Roblox account first.", true);
    }

    const item = getOption(options, "item");
    const account = await database(env, "balance", { user: userId });

    await sendOwnerDM(
      env,
      `${discordUsername} wanted to buy ${item}.\n` +
      `He/she has ${account.balance.toLocaleString()} Token(s).`
    );

    return reply("Your purchase request has been sent!");
  }

  if (name === "robloxregister" || name === "rblxreg") {
    const username = getOption(options, "username");

    if (!username || !/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
      return reply("Enter a valid Roblox username.", true);
    }

    return startRobloxRegistration(interaction, env, username);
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
// ROBLOX OAUTH ROUTES
// ==========================================

async function robloxStart(request, env) {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");

  if (!state) {
    return new Response("Missing authorization state.", { status: 400 });
  }

  const result = await database(env, "get_oauth", { state });
  const pending = result.pending;

  if (!pending) {
    return new Response(
      "This registration link has expired. Run the Discord command again.",
      { status: 400 }
    );
  }

  const challenge = await createCodeChallenge(pending.code_verifier);

  const authorizeUrl = new URL(
    "https://apis.roblox.com/oauth/v1/authorize"
  );

  authorizeUrl.searchParams.set("client_id", env.ROBLOX_CLIENT_ID);
  authorizeUrl.searchParams.set("redirect_uri", ROBLOX_REDIRECT_URI);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("scope", "openid profile");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");

  return Response.redirect(authorizeUrl.toString(), 302);
}

async function robloxCallback(request, env) {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const oauthError = url.searchParams.get("error");

  if (!state) {
    return new Response("Missing OAuth state.", { status: 400 });
  }

  if (oauthError || !code) {
    await database(env, "delete_oauth", { state });

    return new Response(
      "Roblox authorization was cancelled or denied. You can try again in Discord.",
      { status: 400 }
    );
  }

  const pendingResult = await database(env, "get_oauth", { state });
  const pending = pendingResult.pending;

  if (!pending) {
    return new Response(
      "This registration has expired. Run /robloxregister again.",
      { status: 400 }
    );
  }

  try {
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: pending.code_verifier,
      client_id: env.ROBLOX_CLIENT_ID,
      client_secret: env.ROBLOX_CLIENT_SECRET,
      redirect_uri: ROBLOX_REDIRECT_URI
    });

    const tokenResponse = await fetch(
      "https://apis.roblox.com/oauth/v1/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: tokenBody
      }
    );

    const tokens = await tokenResponse.json();

    if (!tokenResponse.ok || !tokens.access_token) {
      console.error("Roblox token exchange failed:", tokens);
      await database(env, "delete_oauth", { state });

      return new Response(
        "Roblox authorization failed. Please run the Discord command again.",
        { status: 400 }
      );
    }

    const userResponse = await fetch(
      "https://apis.roblox.com/oauth/v1/userinfo",
      {
        headers: {
          Authorization: `Bearer ${tokens.access_token}`
        }
      }
    );

    const robloxUser = await userResponse.json();

    if (
      !userResponse.ok ||
      !robloxUser.sub ||
      !robloxUser.preferred_username
    ) {
      console.error("Roblox user info failed:", robloxUser);
      await database(env, "delete_oauth", { state });

      return new Response(
        "Could not retrieve your Roblox account information.",
        { status: 400 }
      );
    }

    const result = await database(env, "complete_oauth", {
      state,
      roblox_id: robloxUser.sub,
      username: robloxUser.preferred_username
    });

    if (result.error === "USERNAME_MISMATCH") {
      return new Response(
        "The authorized Roblox account does not match the username you entered. Run the command again with the correct username.",
        { status: 400 }
      );
    }

    if (result.error === "ALREADY_LINKED") {
      return new Response(
        "This Roblox account is already linked to another Discord account.",
        { status: 409 }
      );
    }

    if (!result.success) {
      return new Response(
        "Your registration expired. Run the Discord command again.",
        { status: 400 }
      );
    }

    return new Response(
      `Roblox account successfully linked!\n\nUsername: ${result.username}\n\nYou can return to Discord now.`,
      {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      }
    );
  } catch (error) {
    console.error("Roblox OAuth callback error:", error);

    await database(env, "delete_oauth", { state });

    return new Response(
      "Something went wrong during Roblox registration. Please try again.",
      { status: 500 }
    );
  }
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

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        status: "online",
        message: "TokenBot database is ready!"
      });
    }

    if (request.method === "GET" && url.pathname === "/roblox/start") {
      try {
        return await robloxStart(request, env);
      } catch (error) {
        console.error("Roblox start error:", error);
        return new Response("Could not start Roblox authorization.", {
          status: 500
        });
      }
    }

    if (request.method === "GET" && url.pathname === "/roblox/callback") {
      try {
        return await robloxCallback(request, env);
      } catch (error) {
        console.error("Roblox callback error:", error);
        return new Response("Roblox authorization failed.", {
          status: 500
        });
      }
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

    // DISCORD INTERACTIONS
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

      if (interaction.type === 1) {
        return new Response('{"type":1}', {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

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
