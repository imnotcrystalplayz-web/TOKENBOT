
const DISCORD_API = "https://discord.com/api/v10";
const WORKER_VERSION = "UB-1.3";

const REWARDS = {
  daily: 86400000,
  weekly: 604800000,
  monthly: 2592000000,
  annually: 31536000000
};

const DEFAULTS = {
  daily: 10,
  weekly: 50,
  monthly: 250,
  annually: 2000
};

// ------------------------------------
// GENERAL HELPERS
// ------------------------------------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function hexToBytes(hex) {
  if (
    typeof hex !== "string" ||
    !/^[0-9a-f]+$/i.test(hex) ||
    hex.length % 2 !== 0
  ) {
    throw new Error("Invalid hexadecimal value.");
  }

  return new Uint8Array(
    hex.match(/.{1,2}/g).map(byte => parseInt(byte, 16))
  );
}

async function verifyDiscordRequest(request, body, publicKey) {
  try {
    const signature = request.headers.get("X-Signature-Ed25519");
    const timestamp = request.headers.get("X-Signature-Timestamp");

    if (!signature || !timestamp || !publicKey) {
      return false;
    }

    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(publicKey),
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      "Ed25519",
      key,
      hexToBytes(signature),
      new TextEncoder().encode(timestamp + body)
    );
  } catch {
    return false;
  }
}

function reply(content, ephemeral = true) {
  return {
    type: 4,
    data: {
      content,
      ...(ephemeral ? { flags: 64 } : {})
    }
  };
}

function getOption(interaction, name) {
  return interaction.data.options?.find(
    option => option.name === name
  )?.value;
}

function getActor(interaction) {
  return interaction.member?.user || interaction.user;
}

function getDisplayName(interaction, user) {
  return interaction.member?.nick ||
    user.global_name ||
    user.username;
}

function cleanPlatform(value) {
  return String(value || "").trim().toLowerCase();
}

function validPlatform(value) {
  return /^[a-z0-9._-]{1,32}$/.test(value);
}

function hasPermission(interaction, env) {
  const user = getActor(interaction);
  const roles = interaction.member?.roles || [];

  return user.id === env.OWNER_ID ||
    roles.includes(env.TOKEN_HANDLER_ROLE_ID);
}

function formatTime(milliseconds) {
  let seconds = Math.ceil(milliseconds / 1000);

  const days = Math.floor(seconds / 86400);
  seconds %= 86400;

  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;

  const minutes = Math.floor(seconds / 60);
  seconds %= 60;

  const parts = [];

  if (days) parts.push(`${days} day${days === 1 ? "" : "s"}`);
  if (hours) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);

  if (seconds || parts.length === 0) {
    parts.push(`${seconds} second${seconds === 1 ? "" : "s"}`);
  }

  if (parts.length === 1) return parts[0];

  return parts.slice(0, -1).join(", ") +
    " and " + parts[parts.length - 1];
}

// ------------------------------------
// SINGLE DATABASE CONNECTION
// ------------------------------------

function getDB(env) {
  const id = env.TOKEN_DB.idFromName("tokenbot-main");
  return env.TOKEN_DB.get(id);
}

async function db(env, action, data = {}) {
  const response = await getDB(env).fetch(
    "https://database.internal/",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ action, ...data })
    }
  );

  const result = await response.json();

  if (!response.ok || !result.ok) {
    throw new Error(result.error || "Database operation failed.");
  }

  return result;
}

// ------------------------------------
// UNIFIED DURABLE OBJECT DATABASE
// ------------------------------------

export class TokenDatabase {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        discord_id TEXT PRIMARY KEY,
        balance INTEGER NOT NULL DEFAULT 50,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS platform_usernames (
        discord_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        username TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (discord_id, platform)
      );

      CREATE TABLE IF NOT EXISTS youtube_rewards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        discord_id TEXT NOT NULL,
        video_id TEXT,
        reward INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        discord_id TEXT,
        actor_id TEXT,
        type TEXT NOT NULL DEFAULT 'legacy',
        action TEXT NOT NULL DEFAULT 'legacy',
        amount INTEGER NOT NULL DEFAULT 0,
        balance_after INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS api_idempotency (
        idempotency_key TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS settings (
        reward TEXT PRIMARY KEY,
        amount INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS claims (
        user_id TEXT NOT NULL,
        reward TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, reward)
      );

      CREATE TABLE IF NOT EXISTS pending (
        user_id TEXT NOT NULL,
        reward TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, reward)
      );
    `);

    // --------------------------------
    // TRANSACTION TABLE MIGRATION
    // --------------------------------

    const columns = Array.from(
      this.ctx.storage.sql.exec(
        "PRAGMA table_info(transactions)"
      )
    ).map(column => column.name);

    const migrations = {
      user_id: "TEXT",
      discord_id: "TEXT",
      actor_id: "TEXT",
      type: "TEXT NOT NULL DEFAULT 'legacy'",
      action: "TEXT NOT NULL DEFAULT 'legacy'",
      amount: "INTEGER NOT NULL DEFAULT 0",
      balance_after: "INTEGER NOT NULL DEFAULT 0",
      created_at: "TEXT"
    };

    for (const [column, definition] of Object.entries(migrations)) {
      if (!columns.includes(column)) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE transactions ADD COLUMN ${column} ${definition}`
        );
      }
    }

    this.ctx.storage.sql.exec(`
      UPDATE transactions
      SET user_id = discord_id
      WHERE user_id IS NULL AND discord_id IS NOT NULL;

      UPDATE transactions
      SET discord_id = user_id
      WHERE discord_id IS NULL AND user_id IS NOT NULL;

      UPDATE transactions
      SET created_at = CURRENT_TIMESTAMP
      WHERE created_at IS NULL;

      UPDATE transactions
      SET action = type
      WHERE action IS NULL OR action = '';
    `);

    // --------------------------------
    // DEFAULT REWARD SETTINGS
    // --------------------------------

    for (const [reward, amount] of Object.entries(DEFAULTS)) {
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO settings (reward, amount)
         VALUES (?, ?)`,
        reward,
        amount
      );
    }
  }

  rows(query, ...params) {
    return Array.from(
      this.ctx.storage.sql.exec(query, ...params)
    );
  }

  // --------------------------------
  // ENSURE USER + INITIAL COOLDOWNS
  // --------------------------------

  ensureUser(userId) {
    const existing = this.rows(
      "SELECT discord_id FROM users WHERE discord_id = ?",
      userId
    )[0];

    // Existing users keep their balances and cooldown timestamps.
    if (existing) return;

    const joinedAt = Date.now();

    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO users (discord_id, balance)
       VALUES (?, 50)`,
      userId
    );

    // Start every reward cooldown when the user is first recorded.
    for (const reward of Object.keys(REWARDS)) {
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO claims
         (user_id, reward, claimed_at)
         VALUES (?, ?, ?)`,
        userId,
        reward,
        joinedAt
      );
    }
  }

  getUser(userId) {
    this.ensureUser(userId);

    return this.rows(
      "SELECT * FROM users WHERE discord_id = ?",
      userId
    )[0];
  }

  async fetch(request) {
    try {
      const body = await request.json();
      const { action } = body;

      // --------------------------------
      // BALANCE
      // --------------------------------

      if (action === "balance") {
        const user = this.getUser(body.userId);

        return json({
          ok: true,
          balance: user.balance
        });
      }

      // --------------------------------
      // GIVE / TAKE / RESET
      // --------------------------------

      if (["give", "take", "reset"].includes(action)) {
        const userId = body.userId;
        const actorId = body.actorId;
        const amount = Number(body.amount || 0);

        this.ensureUser(userId);

        const user = this.getUser(userId);
        let newBalance = user.balance;
        let transactionAmount = 0;

        if (action === "give") {
          if (!Number.isSafeInteger(amount) || amount <= 0) {
            return json({
              ok: false,
              error: "Invalid amount."
            }, 400);
          }

          newBalance += amount;
          transactionAmount = amount;

          if (!Number.isSafeInteger(newBalance)) {
            return json({
              ok: false,
              error: "Balance limit exceeded."
            }, 400);
          }
        }

        if (action === "take") {
          if (!Number.isSafeInteger(amount) || amount <= 0) {
            return json({
              ok: false,
              error: "Invalid amount."
            }, 400);
          }

          if (user.balance < amount) {
            return json({
              ok: false,
              error: "Insufficient balance."
            }, 400);
          }

          newBalance -= amount;
          transactionAmount = amount;
        }

        if (action === "reset") {
          newBalance = 50;
          transactionAmount = newBalance - user.balance;
        }

        this.ctx.storage.sql.exec(
          "UPDATE users SET balance = ? WHERE discord_id = ?",
          newBalance,
          userId
        );

        this.ctx.storage.sql.exec(
          `INSERT INTO transactions
           (user_id, discord_id, actor_id, type, action, amount, balance_after)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          userId,
          userId,
          actorId || null,
          action,
          action,
          transactionAmount,
          newBalance
        );

        return json({
          ok: true,
          balance: newBalance
        });
      }

      // --------------------------------
      // REWARD CONFIGURATION
      // --------------------------------

      if (action === "config") {
        const rewards = {};

        for (const row of this.rows(
          "SELECT reward, amount FROM settings"
        )) {
          rewards[row.reward] = row.amount;
        }

        return json({
          ok: true,
          rewards
        });
      }

      // --------------------------------
      // SET REWARDS
      // --------------------------------

      if (action === "set") {
        if (!Object.hasOwn(DEFAULTS, body.reward)) {
          return json({
            ok: false,
            error: "Invalid reward."
          }, 400);
        }

        if (
          !Number.isSafeInteger(body.amount) ||
          body.amount <= 0
        ) {
          return json({
            ok: false,
            error: "Invalid reward amount."
          }, 400);
        }

        this.ctx.storage.sql.exec(
          "UPDATE settings SET amount = ? WHERE reward = ?",
          body.amount,
          body.reward
        );

        return json({ ok: true });
      }

      // --------------------------------
      // RESERVE REWARD CLAIM
      // --------------------------------

      if (action === "reserve") {
        const { userId, reward, now, cooldown } = body;

        if (
          typeof userId !== "string" ||
          !/^\d{17,22}$/.test(userId) ||
          !Object.hasOwn(REWARDS, reward) ||
          !Number.isFinite(now) ||
          !Number.isSafeInteger(cooldown) ||
          cooldown !== REWARDS[reward]
        ) {
          return json({
            ok: false,
            error: "Invalid claim request."
          }, 400);
        }

        // Create new users and initialize their cooldown timestamps.
        this.ensureUser(userId);

        const last = this.rows(
          `SELECT claimed_at FROM claims
           WHERE user_id = ? AND reward = ?`,
          userId,
          reward
        )[0];

        if (last) {
          const remaining = cooldown - (now - last.claimed_at);

          if (remaining > 0) {
            return json({
              ok: true,
              status: "cooldown",
              remaining
            });
          }
        }

        const existing = this.rows(
          `SELECT idempotency_key, started_at FROM pending
           WHERE user_id = ? AND reward = ?`,
          userId,
          reward
        )[0];

        if (existing && now - existing.started_at < 120000) {
          return json({
            ok: true,
            status: "pending"
          });
        }

        const idempotencyKey = existing
          ? existing.idempotency_key
          : crypto.randomUUID();

        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO pending
           (user_id, reward, idempotency_key, started_at)
           VALUES (?, ?, ?, ?)`,
          userId,
          reward,
          idempotencyKey,
          now
        );

        return json({
          ok: true,
          status: "reserved",
          idempotencyKey
        });
      }

      // --------------------------------
      // COMMIT REWARD CLAIM
      // --------------------------------

      if (action === "commit") {
        const pending = this.rows(
          `SELECT idempotency_key FROM pending
           WHERE user_id = ? AND reward = ?`,
          body.userId,
          body.reward
        )[0];

        if (
          !pending ||
          pending.idempotency_key !== body.idempotencyKey
        ) {
          return json({
            ok: false,
            error: "Claim reservation expired."
          }, 409);
        }

        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO claims
           (user_id, reward, claimed_at)
           VALUES (?, ?, ?)`,
          body.userId,
          body.reward,
          body.claimedAt
        );

        this.ctx.storage.sql.exec(
          `DELETE FROM pending
           WHERE user_id = ? AND reward = ?`,
          body.userId,
          body.reward
        );

        return json({ ok: true });
      }

      // --------------------------------
      // RELEASE REWARD CLAIM
      // --------------------------------

      if (action === "release") {
        this.ctx.storage.sql.exec(
          `DELETE FROM pending
           WHERE user_id = ?
           AND reward = ?
           AND idempotency_key = ?`,
          body.userId,
          body.reward,
          body.idempotencyKey
        );

        return json({ ok: true });
      }

      // --------------------------------
      // CREDIT REWARD
      // --------------------------------

      if (action === "credit") {
        const {
          userId,
          amount,
          idempotencyKey,
          reward
        } = body;

        if (
          typeof userId !== "string" ||
          !/^\d{17,22}$/.test(userId)
        ) {
          return json({
            ok: false,
            error: "Invalid Discord user ID."
          }, 400);
        }

        if (!Number.isSafeInteger(amount) || amount <= 0) {
          return json({
            ok: false,
            error: "Invalid credit amount."
          }, 400);
        }

        if (
          typeof idempotencyKey !== "string" ||
          idempotencyKey.length < 1 ||
          idempotencyKey.length > 200
        ) {
          return json({
            ok: false,
            error: "Invalid idempotency key."
          }, 400);
        }

        if (!Object.hasOwn(REWARDS, reward)) {
          return json({
            ok: false,
            error: "Invalid reward."
          }, 400);
        }

        const result = this.ctx.storage.transactionSync(() => {
          const previous = this.rows(
            `SELECT user_id, amount, balance_after
             FROM api_idempotency
             WHERE idempotency_key = ?`,
            idempotencyKey
          )[0];

          if (previous) {
            if (
              previous.user_id !== userId ||
              previous.amount !== amount
            ) {
              return {
                ok: false,
                conflict: true,
                error: "Idempotency key conflict."
              };
            }

            return {
              ok: true,
              duplicate: true,
              balance: previous.balance_after
            };
          }

          this.ensureUser(userId);

          const user = this.getUser(userId);
          const newBalance = user.balance + amount;

          if (!Number.isSafeInteger(newBalance)) {
            return {
              ok: false,
              error: "Balance limit exceeded."
            };
          }

          this.ctx.storage.sql.exec(
            "UPDATE users SET balance = ? WHERE discord_id = ?",
            newBalance,
            userId
          );

          this.ctx.storage.sql.exec(
            `INSERT INTO transactions
             (user_id, discord_id, actor_id, type, action, amount, balance_after)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            userId,
            userId,
            "Reward System",
            `${reward}_reward`,
            `${reward}_reward`,
            amount,
            newBalance
          );

          this.ctx.storage.sql.exec(
            `INSERT INTO api_idempotency
             (idempotency_key, user_id, amount, balance_after)
             VALUES (?, ?, ?, ?)`,
            idempotencyKey,
            userId,
            amount,
            newBalance
          );

          return {
            ok: true,
            duplicate: false,
            balance: newBalance
          };
        });

        if (!result.ok) {
          return json(result, result.conflict ? 409 : 400);
        }

        return json(result);
      }

      // --------------------------------
      // GET USERNAME
      // --------------------------------

      if (action === "get_username") {
        const result = this.rows(
          `SELECT username FROM platform_usernames
           WHERE discord_id = ? AND platform = ?`,
          body.userId,
          body.platform
        )[0];

        return json({
          ok: true,
          username: result?.username || null
        });
      }

      // --------------------------------
      // SET USERNAME
      // --------------------------------

      if (action === "set_username") {
        this.ensureUser(body.userId);

        this.ctx.storage.sql.exec(
          `INSERT INTO platform_usernames
           (discord_id, platform, username, updated_at)
           VALUES (?, ?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(discord_id, platform)
           DO UPDATE SET
             username = excluded.username,
             updated_at = CURRENT_TIMESTAMP`,
          body.userId,
          body.platform,
          body.username
        );

        return json({ ok: true });
      }

      // --------------------------------
      // REMOVE USERNAME
      // --------------------------------

      if (action === "remove_username") {
        const existing = this.rows(
          `SELECT username FROM platform_usernames
           WHERE discord_id = ? AND platform = ?`,
          body.userId,
          body.platform
        )[0];

        if (!existing) {
          return json({
            ok: false,
            error: "You haven't registered that platform."
          });
        }

        this.ctx.storage.sql.exec(
          `DELETE FROM platform_usernames
           WHERE discord_id = ? AND platform = ?`,
          body.userId,
          body.platform
        );

        return json({ ok: true });
      }

      return json({
        ok: false,
        error: "Unknown database action."
      }, 400);

    } catch (error) {
      console.error("[DATABASE ERROR]", error.message, error.stack);

      return json({
        ok: false,
        error: error.message
      }, 500);
    }
  }
}

// ------------------------------------
// DISCORD COMMAND OPTIONS
// ------------------------------------

const STRING = 3;
const USER = 6;
const INTEGER = 4;

function stringOption(name, description, required = true) {
  return {
    type: STRING,
    name,
    description,
    required
  };
}

function userOption(name = "user") {
  return {
    type: USER,
    name,
    description: "Select a Discord user",
    required: true
  };
}

function integerOption(name = "amount") {
  return {
    type: INTEGER,
    name,
    description: "Enter an amount",
    required: true,
    min_value: 1
  };
}

// ------------------------------------
// ALL COMMAND DEFINITIONS
// ------------------------------------

const commands = [
  {
    name: "ping",
    description: "Check if the bot is online"
  },

  ...["tokenbalance", "tokenbal", "tb"].map(name => ({
    name,
    description: "Check your token balance"
  })),

  ...["tokenbalspect", "tokenbalancespectation", "tbs"].map(name => ({
    name,
    description: "Check another user's token balance",
    options: [userOption()]
  })),

  {
    name: "give",
    description: "Give tokens to a user",
    options: [userOption(), integerOption()]
  },

  {
    name: "take",
    description: "Take tokens from a user",
    options: [userOption(), integerOption()]
  },

  {
    name: "reset",
    description: "Reset a user's balance to 50 tokens",
    options: [userOption()]
  },

  {
    name: "register",
    description: "Register a gaming platform username",
    options: [
      stringOption("platform", "Gaming platform, e.g. roblox"),
      stringOption("username", "Your username on that platform")
    ]
  },

  {
    name: "reg",
    description: "Register a gaming platform username",
    options: [
      stringOption("platform", "Gaming platform, e.g. roblox"),
      stringOption("username", "Your username on that platform")
    ]
  },

  {
    name: "unregister",
    description: "Unregister a gaming platform username",
    options: [
      stringOption("platform", "Platform to unregister")
    ]
  },

  {
    name: "unreg",
    description: "Unregister a gaming platform username",
    options: [
      stringOption("platform", "Platform to unregister")
    ]
  },

  {
    name: "reregister",
    description: "Update an existing platform username",
    options: [
      stringOption("platform", "Gaming platform"),
      stringOption("username", "Your new username")
    ]
  },

  {
    name: "rereg",
    description: "Update an existing platform username",
    options: [
      stringOption("platform", "Gaming platform"),
      stringOption("username", "Your new username")
    ]
  },

  {
    name: "requestbuy",
    description: "Send a purchase request to the bot owner",
    options: [
      stringOption("platform", "Game platform, e.g. roblox"),
      stringOption("game", "Game name, e.g. doors"),
      stringOption("item", "What you want to buy"),
      stringOption("username", "Username, or *platform for registered username")
    ]
  },

  {
    name: "youtubeverify",
    description: "YouTube verification (not configured yet)"
  },

  ...Object.keys(REWARDS).map(reward => ({
    name: "set" + reward,
    description: `Set the ${reward} reward amount.`,
    options: [
      integerOption()
    ]
  })),

  {
    name: "claim",
    description: "Claim a reward.",
    options: [
      {
        type: STRING,
        name: "reward",
        description: "Select your reward",
        required: true,
        choices: [
          { name: "Daily", value: "daily" },
          { name: "Weekly", value: "weekly" },
          { name: "Monthly", value: "monthly" },
          { name: "Annually", value: "annually" }
        ]
      }
    ]
  }
];

// ------------------------------------
// REGISTER ALL COMMANDS
// ------------------------------------

async function registerCommands(env) {
  if (
    !env.DISCORD_APPLICATION_ID ||
    !env.GUILD_ID ||
    !env.DISCORD_BOT_TOKEN
  ) {
    throw new Error("Missing Discord registration configuration.");
  }

  const response = await fetch(
    `${DISCORD_API}/applications/${env.DISCORD_APPLICATION_ID}/guilds/${env.GUILD_ID}/commands`,
    {
      method: "PUT",
      headers: {
        "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(commands)
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(JSON.stringify(result));
  }

  return result;
}

// ------------------------------------
// BUY REQUEST CARD (COMPONENTS V2)
// ------------------------------------

function buildBuyRequestCard(data) {
  const {
    displayName,
    discordUsername,
    item,
    balance,
    platform,
    game,
    username
  } = data;

  return {
    flags: 1 << 15,

    allowed_mentions: {
      parse: []
    },

    components: [
      {
        type: 17,
        accent_color: 0x2389E8,

        components: [
          {
            type: 10,
            content: "# Buy Request"
          },
          {
            type: 10,
            content:
              `**${displayName}** (${discordUsername}) wants to buy **${item}**!`
          },
          {
            type: 14,
            divider: true,
            spacing: 1
          },
          {
            type: 10,
            content:
              `**He/She has ${balance.toLocaleString()} Token(s)!**`
          },
          {
            type: 14,
            divider: true,
            spacing: 1
          },
          {
            type: 10,
            content:
              `**Platform:** ${platform}\n` +
              `**Game:** ${game}\n` +
              `**His/Her ${platform} username is ${username}**`
          },
          {
            type: 14,
            divider: true,
            spacing: 1
          }
        ]
      }
    ]
  };
}

// ------------------------------------
// OWNER DM
// ------------------------------------

async function sendOwnerDM(env, messagePayload) {
  if (!env.OWNER_ID || !env.DISCORD_BOT_TOKEN) {
    throw new Error("Owner ID or bot token is missing.");
  }

  const headers = {
    "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}`,
    "Content-Type": "application/json"
  };

  const dmResponse = await fetch(
    `${DISCORD_API}/users/@me/channels`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        recipient_id: env.OWNER_ID
      })
    }
  );

  const dm = await dmResponse.json();

  if (!dmResponse.ok) {
    throw new Error("Couldn't open the owner's DM.");
  }

  const messageResponse = await fetch(
    `${DISCORD_API}/channels/${dm.id}/messages`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(messagePayload)
    }
  );

  if (!messageResponse.ok) {
    const error = await messageResponse.text();
    throw new Error(`Couldn't send the buy request DM: ${error}`);
  }
}

// ------------------------------------
// MAIN COMMAND HANDLER
// ------------------------------------

async function handleCommand(interaction, env) {
  const command = interaction.data.name;
  const actor = getActor(interaction);
  const actorId = actor.id;

  // PING

  if (command === "ping") {
    return reply("Pong! The unified bot is online.");
  }

  // BALANCE

  if (["tokenbalance", "tokenbal", "tb"].includes(command)) {
    const result = await db(env, "balance", {
      userId: actorId
    });

    return reply(
      `You have **${result.balance.toLocaleString()} Token(s)!**`
    );
  }

  // OTHER USER BALANCE

  if (["tokenbalspect", "tokenbalancespectation", "tbs"].includes(command)) {
    const target = getOption(interaction, "user");

    const result = await db(env, "balance", {
      userId: target
    });

    return reply(
      `<@${target}> has **${result.balance.toLocaleString()} Token(s)!**`
    );
  }

  // GIVE / TAKE / RESET

  if (["give", "take", "reset"].includes(command)) {
    if (!hasPermission(interaction, env)) {
      return reply("You don't have permission to use this command.");
    }

    const target = getOption(interaction, "user");
    const amount = getOption(interaction, "amount");

    const result = await db(env, command, {
      userId: target,
      actorId,
      amount
    });

    if (command === "give") {
      return reply(
        `Successfully gave **${amount.toLocaleString()} Token(s)** to <@${target}>. New balance: **${result.balance.toLocaleString()}**.`
      );
    }

    if (command === "take") {
      return reply(
        `Successfully took **${amount.toLocaleString()} Token(s)** from <@${target}>. New balance: **${result.balance.toLocaleString()}**.`
      );
    }

    return reply(
      `Successfully reset <@${target}>'s balance to **50 Token(s)**.`
    );
  }

  // REGISTER

  if (["register", "reg"].includes(command)) {
    const platform = cleanPlatform(getOption(interaction, "platform"));
    const username = String(getOption(interaction, "username") || "").trim();

    if (!validPlatform(platform)) {
      return reply("Invalid platform name.");
    }

    if (!username || username.length > 100) {
      return reply("Please enter a valid username (maximum 100 characters).");
    }

    const existing = await db(env, "get_username", {
      userId: actorId,
      platform
    });

    if (existing.username) {
      return reply(
        `You already registered **${platform}** as **${existing.username}**. Use \`/reregister\` to change it.`
      );
    }

    await db(env, "set_username", {
      userId: actorId,
      platform,
      username
    });

    return reply(
      `Successfully registered your **${platform}** username as **${username}**!`
    );
  }

  // UNREGISTER

  if (["unregister", "unreg"].includes(command)) {
    const platform = cleanPlatform(getOption(interaction, "platform"));

    if (!validPlatform(platform)) {
      return reply("Invalid platform name.");
    }

    await db(env, "remove_username", {
      userId: actorId,
      platform
    });

    return reply(
      `Successfully unregistered your **${platform}** username.`
    );
  }

  // REREGISTER

  if (["reregister", "rereg"].includes(command)) {
    const platform = cleanPlatform(getOption(interaction, "platform"));
    const username = String(getOption(interaction, "username") || "").trim();

    if (!validPlatform(platform)) {
      return reply("Invalid platform name.");
    }

    if (!username || username.length > 100) {
      return reply("Please enter a valid username (maximum 100 characters).");
    }

    const existing = await db(env, "get_username", {
      userId: actorId,
      platform
    });

    if (!existing.username) {
      return reply(
        `You haven't registered **${platform}** yet. Use \`/register\` first.`
      );
    }

    await db(env, "set_username", {
      userId: actorId,
      platform,
      username
    });

    return reply(
      `Successfully updated your **${platform}** username to **${username}**!`
    );
  }

  // BUY REQUEST

  if (command === "requestbuy") {
    const platform = cleanPlatform(getOption(interaction, "platform"));
    const game = String(getOption(interaction, "game") || "").trim();
    const item = String(getOption(interaction, "item") || "").trim();
    const usernameInput = String(getOption(interaction, "username") || "").trim();

    if (!validPlatform(platform)) {
      return reply("Invalid platform name.");
    }

    if (
      !game || game.length > 100 ||
      !item || item.length > 100 ||
      !usernameInput || usernameInput.length > 100
    ) {
      return reply("Please fill in all four fields with valid values.");
    }

    let resolvedUsername = usernameInput;

    if (usernameInput.startsWith("*")) {
      const requestedPlatform = cleanPlatform(usernameInput.slice(1));

      if (!validPlatform(requestedPlatform)) {
        return reply("Invalid registered platform reference.");
      }

      if (requestedPlatform !== platform) {
        return reply(
          `The username reference must match the selected platform (**${platform}**). Use \`*${platform}\`.`
        );
      }

      const registered = await db(env, "get_username", {
        userId: actorId,
        platform: requestedPlatform
      });

      if (!registered.username) {
        return reply(
          `You haven't registered a **${requestedPlatform}** username. Use \`/register\` first.`
        );
      }

      resolvedUsername = registered.username;
    }

    const account = await db(env, "balance", {
      userId: actorId
    });

    const discordDisplayName = getDisplayName(interaction, actor);
    const discordUsername = `@${actor.username}`;

    const message = buildBuyRequestCard({
      displayName: discordDisplayName,
      discordUsername,
      item,
      balance: account.balance,
      platform,
      game,
      username: resolvedUsername
    });

    try {
      await sendOwnerDM(env, message);
    } catch (error) {
      console.error("[BUY REQUEST ERROR]", error.message);

      return reply(
        "Your buy request couldn't be sent. Please try again later."
      );
    }

    return reply("Your Buy Request has been successfully sent to the owner!");
  }

  // YOUTUBE VERIFY

  if (command === "youtubeverify") {
    return reply("YouTube verification isn't configured yet.");
  }

  // SET REWARDS

  if (command.startsWith("set")) {
    if (!hasPermission(interaction, env)) {
      return reply("You don't have permission to use this command.");
    }

    const reward = command.slice(3);
    const amount = getOption(interaction, "amount");

    if (!Object.hasOwn(REWARDS, reward)) {
      return reply("Invalid reward type.");
    }

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return reply("Please enter a valid positive number.");
    }

    await db(env, "set", {
      reward,
      amount
    });

    return reply(
      `The ${reward} reward has been updated to ${amount.toLocaleString()} tokens.`
    );
  }

  // CLAIM REWARDS

  if (command === "claim") {
    const reward = getOption(interaction, "reward");

    if (!Object.hasOwn(REWARDS, reward)) {
      return reply("Invalid reward selection.");
    }

    const config = await db(env, "config");
    const amount = config.rewards[reward];

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return reply("This reward is currently unavailable.");
    }

    const now = Date.now();

    const reservation = await db(env, "reserve", {
      userId: actorId,
      reward,
      now,
      cooldown: REWARDS[reward]
    });

    if (reservation.status === "cooldown") {
      return reply(
        "This reward has already been claimed. Please try again after " +
        formatTime(reservation.remaining) + "."
      );
    }

    if (reservation.status === "pending") {
      return reply(
        "Your reward is currently being processed. Please try again shortly."
      );
    }

    try {
      await db(env, "credit", {
        userId: actorId,
        amount,
        reward,
        idempotencyKey: reservation.idempotencyKey
      });

      await db(env, "commit", {
        userId: actorId,
        reward,
        idempotencyKey: reservation.idempotencyKey,
        claimedAt: Date.now()
      });

      return reply(
        `Successfully claimed your ${reward} reward of ${amount.toLocaleString()} tokens!`
      );

    } catch (error) {
      console.error(
        "[CLAIM ERROR]",
        error.message,
        error.stack
      );

      return reply(
        "Your reward could not be confirmed yet. Please try again shortly."
      );
    }
  }

  return reply("Unknown command.");
}

// ------------------------------------
// MAIN WORKER
// ------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // HEALTH

    if (url.pathname === "/health") {
      return json({
        status: "online",
        version: WORKER_VERSION,
        message: "Unified bot is running!"
      });
    }

    // VERSION

    if (url.pathname === "/version") {
      return json({
        version: WORKER_VERSION,
        commands,
        commandCount: commands.length
      });
    }

    // REGISTER COMMANDS

    if (url.pathname === "/register") {
      if (request.method !== "POST") {
        return json({
          error: "Method not allowed. Use POST."
        }, 405);
      }

      if (
        !env.SETUP_SECRET ||
        request.headers.get("Authorization") !==
        `Bearer ${env.SETUP_SECRET}`
      ) {
        return json({
          error: "Unauthorized."
        }, 401);
      }

      try {
        const result = await registerCommands(env);

        return json({
          status: "success",
          version: WORKER_VERSION,
          registered: result.length,
          commands: result.map(command => command.name)
        });

      } catch (error) {
        console.error("[REGISTER ERROR]", error.message);

        return json({
          status: "error",
          message: error.message
        }, 500);
      }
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
        return new Response("Invalid request signature.", {
          status: 401
        });
      }

      let interaction;

      try {
        interaction = JSON.parse(body);
      } catch {
        return new Response("Invalid JSON.", {
          status: 400
        });
      }

      if (interaction.type === 1) {
        return json({ type: 1 });
      }

      if (interaction.type === 2) {
        try {
          const response = await handleCommand(interaction, env);
          return json(response);

        } catch (error) {
          console.error(
            "[COMMAND ERROR]",
            error.message,
            error.stack
          );

          return json(
            reply("An unexpected error occurred. Please try again.")
          );
        }
      }
    }

    return json({
      error: "Not found."
    }, 404);
  }
};
