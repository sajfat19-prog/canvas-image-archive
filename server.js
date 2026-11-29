require("dotenv").config();

const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const multer = require("multer");
const axios = require("axios");
const FormData = require("form-data");
const helmet = require("helmet");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const app = express();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("localhost")
    ? { rejectUnauthorized: false }
    : false
});

const PORT = Number(process.env.PORT || 3000);
const MAX_FILE_SIZE_MB = Number(process.env.MAX_FILE_SIZE_MB || 45);
const uploadDir = path.join(__dirname, "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json());
app.use(session({
  store: new PgSession({ pool, createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || "development-only-change-me",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 8 * 60 * 60 * 1000
  }
}));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").slice(0, 12);
    cb(null, `${crypto.randomUUID()}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE_MB * 1024 * 1024, files: 30 }
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS image_counter (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      next_number INTEGER NOT NULL
    );
    INSERT INTO image_counter (id, next_number)
    VALUES (1, 776) ON CONFLICT (id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS images (
      id BIGINT PRIMARY KEY,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT,
      size_bytes BIGINT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      telegram_file_id TEXT,
      telegram_message_id BIGINT,
      error_message TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      uploaded_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS images_created_at_idx ON images(created_at DESC);
    CREATE INDEX IF NOT EXISTS images_status_idx ON images(status);
  `);
}

function requireAuth(req, res, next) {
  if (req.session && req.session.authenticated) return next();
  return res.status(401).json({ error: "يلزم تسجيل الدخول أولاً." });
}

app.post("/api/login", (req, res) => {
  const password = String(req.body.password || "");
  if (!process.env.ADMIN_PASSWORD) {
    return res.status(503).json({ error: "لم يتم إعداد ADMIN_PASSWORD في متغيرات البيئة." });
  }
  if (password !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: "كلمة المرور غير صحيحة." });
  }
  req.session.authenticated = true;
  res.json({ ok: true });
});

app.post("/api/logout", requireAuth, (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get("/api/me", (req, res) => {
  res.json({ authenticated: Boolean(req.session && req.session.authenticated) });
});

app.get("/api/stats", requireAuth, async (_req, res, next) => {
  try {
    const result = await pool.query(`
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE status = 'uploaded')::int AS uploaded,
             COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
             COUNT(*) FILTER (WHERE status = 'pending')::int AS pending
      FROM images
    `);
    const counter = await pool.query("SELECT next_number FROM image_counter WHERE id = 1");
    res.json({ ...result.rows[0], nextNumber: Number(counter.rows[0].next_number) });
  } catch (e) { next(e); }
});

app.get("/api/images", requireAuth, async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim();
    const limit = Math.min(Number(req.query.limit || 100), 250);
    let result;
    if (q && /^\d+$/.test(q)) {
      result = await pool.query(
        "SELECT * FROM images WHERE id = $1 ORDER BY created_at DESC LIMIT 1",
        [Number(q)]
      );
    } else if (q) {
      result = await pool.query(
        "SELECT * FROM images WHERE original_name ILIKE $1 ORDER BY created_at DESC LIMIT $2",
        [`%${q}%`, limit]
      );
    } else {
      result = await pool.query(
        "SELECT * FROM images ORDER BY created_at DESC LIMIT $1",
        [limit]
      );
    }
    res.json(result.rows);
  } catch (e) { next(e); }
});

async function reserveNumber() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      "SELECT next_number FROM image_counter WHERE id = 1 FOR UPDATE"
    );
    const number = Number(result.rows[0].next_number);
    await client.query("UPDATE image_counter SET next_number = $1 WHERE id = 1", [number + 2]);
    await client.query("COMMIT");
    return number;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

async function sendDocumentToTelegram(filePath, fileName, caption) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) throw new Error("إعدادات بوت تليجرام غير مكتملة.");

  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("caption", caption);
  form.append("document", fs.createReadStream(filePath), {
    filename: fileName,
    contentType: "application/octet-stream"
  });

  const response = await axios.post(
    `https://api.telegram.org/bot${token}/sendDocument`,
    form,
    { headers: form.getHeaders(), maxBodyLength: Infinity, maxContentLength: Infinity, timeout: 180000 }
  );
  if (!response.data || !response.data.ok) {
    throw new Error(response.data?.description || "تعذر إرسال الملف إلى تليجرام.");
  }
  const message = response.data.result;
  return {
    fileId: message.document?.file_id || null,
    messageId: message.message_id
  };
}

app.post("/api/upload", requireAuth, upload.array("images", 30), async (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: "اختر صورة واحدة على الأقل." });

  const results = [];
  for (const file of files) {
    let number;
    try {
      number = await reserveNumber();
      const ext = path.extname(file.originalname || "").toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 10);
      const telegramName = `${number}${ext || ".jpg"}`;

      await pool.query(
        `INSERT INTO images (id, original_name, stored_name, mime_type, size_bytes, status)
         VALUES ($1, $2, $3, $4, $5, 'pending')`,
        [number, file.originalname, path.basename(file.path), file.mimetype, file.size]
      );

      const sent = await sendDocumentToTelegram(
        file.path,
        telegramName,
        `رقم الصورة: ${number}`
      );

      await pool.query(
        `UPDATE images SET status='uploaded', telegram_file_id=$1,
         telegram_message_id=$2, uploaded_at=NOW() WHERE id=$3`,
        [sent.fileId, sent.messageId, number]
      );
      results.push({ number, status: "uploaded", fileName: telegramName });
    } catch (e) {
      if (number) {
        await pool.query(
          "UPDATE images SET status='failed', error_message=$1 WHERE id=$2",
          [String(e.message || "Upload failed").slice(0, 500), number]
        ).catch(() => {});
        results.push({ number, status: "failed", error: e.message });
      } else {
        results.push({ status: "failed", error: e.message });
      }
    } finally {
      fs.promises.unlink(file.path).catch(() => {});
    }
  }
  res.json({ results });
});

app.get("/api/health", (_req, res) => res.json({ ok: true }));

app.use(express.static(path.join(__dirname, "public")));

app.use((err, _req, res, _next) => {
  console.error(err);
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE"
      ? `حجم الملف أكبر من الحد المسموح (${MAX_FILE_SIZE_MB} MB).`
      : err.message });
  }
  res.status(500).json({ error: "حدث خطأ داخلي أثناء تنفيذ العملية." });
});

initDb().then(() => {
  app.listen(PORT, () => console.log(`Canvas Image Archive listening on ${PORT}`));
}).catch(err => {
  console.error("Database initialization failed:", err);
  process.exit(1);
});
