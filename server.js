import express from "express";
import mongoose from "mongoose";
import cors from "cors";
import dotenv from "dotenv";
import multer from "multer";

dotenv.config();
const app = express();

// add runtime hints for environments without global fetch / AbortController
if (typeof fetch === "undefined") {
  console.warn(
    "⚠️ global fetch is not available. If you're running Node <18, either upgrade Node or install a fetch polyfill (e.g. node-fetch). Gemini requests will fall back to safe suggestions."
  );
}
if (typeof AbortController === "undefined") {
  console.warn(
    '⚠️ AbortController is not available. Timeouts for external requests may not work as expected. Install "abort-controller" or upgrade Node.'
  );
}

// Middleware
app.use(
  cors({
    origin: [
      "https://moodbuster.vercel.app",
      "https://moodbuster.vercel.app/",
      "http://localhost:5173",
      "http://localhost:3000"
    ],
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true
  })
);

// handle preflight requests
app.options("*", cors());

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));


// MongoDB connection (optional, if you’re saving data)
mongoose
  .connect(process.env.MONGO_URI, {
    useNewUrlParser: true,
    useUnifiedTopology: true
  })
  .then(() => console.log("✅ MongoDB connected"))
  .catch((err) => console.error("❌ MongoDB connection error:", err));

// Multer setup (if you want file upload)
const upload = multer({ storage: multer.memoryStorage() });

function getFallbackSuggestions(emotion) {
  const base = {
    happy: [
      "Keep it up — call a friend and share the good mood.",
      "Play a favorite upbeat playlist and dance for 5 minutes.",
      "Write down three things you're grateful for right now."
    ],
    sad: [
      "Try a short walk outside for fresh air and a change of scene.",
      "Write down one small thing you can do now to feel better.",
      "Listen to a calming playlist and practice deep breathing for 3 minutes."
    ],
    angry: [
      "Step away for a moment and take three slow deep breaths.",
      "Try a grounding exercise: name 5 things you can see, 4 you can touch.",
      "Do a 5-minute physical activity to release tension."
    ],
    anxious: [
      "Focus on a simple breathing pattern: 4-4-4 for a few minutes.",
      "Try a quick guided meditation or grounding exercise.",
      "Write out what's worrying you and one small next step you can take."
    ]
  };

    const key = (emotion || "").toLowerCase();
  const suggestions = base[key] || [
    `Here are some gentle ideas to try when you're feeling ${emotion || "this way"}:`,
    "Take three slow breaths and give yourself permission to pause.",
    "Do one small, kind action for yourself — a cup of tea or a short walk.",
    "Call or text someone you trust and tell them how you're doing."
  ];

  return suggestions.join(" ");
}

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.GEMINI_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.0-flash";

// POST /api/analyze
app.post("/api/analyze", async (req, res) => {
  try {
    const { emotion, image } = req.body;

    // If no Gemini key, return safe fallback so frontend remains functional
    if (!GEMINI_API_KEY) {
      console.warn("⚠️ GEMINI API key missing — returning fallback suggestions.");
      const suggestions = getFallbackSuggestions(emotion);
      return res.json({ suggestions });
    }

    // Build prompt
    let prompt = `Suggest some uplifting and comforting tips or fun activities for someone who is feeling ${emotion}.`;
    if (image) {
      prompt +=
        " The user has also provided an image; do not describe it, just focus on offering friendly support.";
    }

    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

     // Use global fetch (Node >=18). Add timeout via AbortController.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const body = {
      // keep a simple request shape; many gemini examples accept 'prompt' or 'inputs'
      // use contents/parts shape previously used in codebase for compatibility
      contents: [
        {
          parts: [{ text: prompt }]
        }
      ]
    };

    let response;
    try {
      response = await fetch(geminiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal
      });
    } catch (fetchErr) {
      clearTimeout(timeout);
         console.error("❌ Fetch to Gemini failed:", fetchErr?.message || fetchErr);
      // On network/fetch error, return fallback suggestions
      const suggestions = getFallbackSuggestions(emotion);
      return res.json({ suggestions });
    }
    clearTimeout(timeout);

      if (!response.ok) {
      const errorText = await response.text().catch(() => "No error text");
      console.error("❌ Gemini API Error:", response.status, errorText);
      // return fallback rather than a 500 so frontend can continue working
      const suggestions = getFallbackSuggestions(emotion);
      return res.json({ suggestions });
    }

    const rawText = await response.text().catch(() => "");
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch (parseErr) {
      // Not JSON — keep rawText inside an object for extraction below
      data = { _rawText: rawText };
    }

    // choose the most likely candidate from different API shapes
    const rawCandidate =
      data?.candidates?.[0]?.content?.parts?.[0]?.text ||
      data?.candidate?.content?.parts?.[0]?.text ||
      data?.output?.[0]?.content?.[0]?.text ||
      data?._rawText ||
      null;

    // normalize any JSON-encoded string / array / object into a plain string
    const normalize = (input) => {
      if (!input) return null;
      if (typeof input === "object") {
        if (Array.isArray(input)) return input.join("\n");
        if (input.suggestions) {
          if (typeof input.suggestions === "string") return input.suggestions;
          if (Array.isArray(input.suggestions)) return input.suggestions.join("\n");
        }
        if (input.text) return input.text;
        return JSON.stringify(input);
      }

      const tryParse = (str) => {
        try {
          return JSON.parse(str);
        } catch {
          return null;
        }
      };

      let parsed = tryParse(input);
      if (parsed !== null) return normalize(parsed);

      const cleaned = input.replace(/\\"/g, '"').replace(/\\n/g, "\n").trim();
      parsed = tryParse(cleaned);
      if (parsed !== null) return normalize(parsed);

      return cleaned;
    };

    const suggestions = normalize(rawCandidate) || getFallbackSuggestions(emotion);

    res.json({ suggestions });
  } catch (error) {
    console.error("❌ Server Error:", error);
    // return fallback if anything unexpected fails
    const suggestions = getFallbackSuggestions(req.body?.emotion);
    res.json({ suggestions });
  }
});

// Default route
app.get("/", (req, res) => {
  res.send("✅ Mood Buster Backend is running...");
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`🚀 Server running at http://localhost:${PORT}`);
});