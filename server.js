require("dotenv").config();
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const cookieParser = require("cookie-parser");

const SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");
if (!process.env.JWT_SECRET) console.warn("Tip: add JWT_SECRET=<long random text> to .env so logins survive a restart.");

// One account type for everyone. Host or guest is just a choice made after logging in.
const User = mongoose.model("User", new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  hash: { type: String, required: true },
}, { timestamps: true }));

const Party = mongoose.model("Party", new mongoose.Schema({
  host: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  celebrant: { type: String, required: true, trim: true, maxlength: 80 },
  age: { type: Number, min: 1, max: 120 },
  date: { type: String, required: true },
  time: { type: String, default: "" },
  venue: { type: String, default: "", trim: true, maxlength: 120 },
  message: { type: String, default: "", trim: true, maxlength: 500 },
  // Unguessable code used in the public invite link: /join/<inviteCode>
  inviteCode: { type: String, unique: true, sparse: true },
  // When the host last pressed "Remind pending guests" (limits how often reminders can go out).
  lastReminderAt: Date,
}, { timestamps: true }));

const STATUS = ["Pending", "Confirmed", "Declined"];
const Invite = mongoose.model("Invite", new mongoose.Schema({
  party: { type: mongoose.Schema.Types.ObjectId, ref: "Party", required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  email: { type: String, required: true, lowercase: true, trim: true, index: true },
  status: { type: String, enum: STATUS, default: "Pending" },
  // Table the host seats this guest at (e.g. "5" or "A2"). Empty until the host sets it.
  table: { type: String, default: "", trim: true, maxlength: 10 },
  respondedAt: Date,
}, { timestamps: true }));
Invite.schema.index({ party: 1, email: 1 }, { unique: true });

// One private conversation per invite (= one guest at one party), between that guest and the party's host.
const Message = mongoose.model("Message", new mongoose.Schema({
  invite: { type: mongoose.Schema.Types.ObjectId, ref: "Invite", required: true, index: true },
  from: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  text: { type: String, required: true, trim: true, maxlength: 1000 },
  readByRecipient: { type: Boolean, default: false },
}, { timestamps: true }));

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "20kb" }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "public")));

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e);
  const bad = ["ValidationError", "CastError"].includes(e.name);
  res.status(bad ? 400 : 500).json({ error: bad ? "Check your input and try again." : "Something went wrong. Try again." });
});

app.use("/api", async (req, res, next) => {
  try { req.user = await User.findById(jwt.verify(req.cookies.token || "", SECRET).id); } catch (e) { req.user = null; }
  next();
});
const auth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: "Please log in first." }));
const pub = (u) => ({ id: u.id, name: u.name, email: u.email });
const setCookie = (res, u) => res.cookie("token", jwt.sign({ id: u.id }, SECRET, { expiresIn: "7d" }), { httpOnly: true, sameSite: "lax", maxAge: 7 * 864e5 });
const EMAIL = /^\S+@\S+\.\S+$/;
const str = (v) => String(v == null ? "" : v).trim();

// ---- past parties ----
// A party is "past" once its date has gone by (today's parties are still open).
// Dates use this computer's local calendar day, so run the server in the same time zone as your guests.
const pad = (n) => String(n).padStart(2, "0");
const todayStr = () => { const d = new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };
const isPast = (p) => p.date < todayStr();
const PAST_MSG = "This party has already happened, so it can't be changed.";
function checkParty(f) {
  if (!f.celebrant) return "Enter who the party is for.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date) || isNaN(new Date(f.date + "T00:00:00"))) return "Pick the party date.";
  if (f.date < todayStr()) return "The party date can't be in the past. Pick today or a later date.";
  if (f.time && !/^\d{2}:\d{2}$/.test(f.time)) return "Enter a valid start time.";
  return null;
}
const when = (p) => p.date + (p.time ? " at " + p.time : "") + (p.venue ? " · " + p.venue : "");

// Unread message counts per invite, for messages sent by the *other* person.
async function unreadByInvite(inviteIds, userId) {
  if (!inviteIds.length) return {};
  const rows = await Message.aggregate([
    { $match: { invite: { $in: inviteIds }, from: { $ne: userId }, readByRecipient: false } },
    { $group: { _id: "$invite", n: { $sum: 1 } } },
  ]);
  const map = {};
  rows.forEach((r) => { map[String(r._id)] = r.n; });
  return map;
}

// ---- invite links ----
const newCode = () => crypto.randomBytes(9).toString("base64url");
// Set PUBLIC_URL in .env (e.g. your ngrok or hosted address) so links never say localhost.
const baseUrl = (req) => (process.env.PUBLIC_URL || req.protocol + "://" + req.get("host")).replace(/\/$/, "");
const inviteUrl = (req, p) => baseUrl(req) + "/join/" + p.inviteCode;

// ---- account ----
app.post("/api/register", wrap(async (req, res) => {
  const name = str(req.body.name), email = str(req.body.email).toLowerCase(), pw = str(req.body.password);
  if (!name) return res.status(400).json({ error: "Enter your name." });
  if (!EMAIL.test(email)) return res.status(400).json({ error: "Enter a valid email address." });
  if (pw.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters." });
  if (await User.exists({ email })) return res.status(409).json({ error: "That email already has an account. Log in instead." });
  const u = await User.create({ name, email, hash: await bcrypt.hash(pw, 10) });
  setCookie(res, u);
  res.status(201).json(pub(u));
}));
app.post("/api/login", wrap(async (req, res) => {
  const u = await User.findOne({ email: str(req.body.email).toLowerCase() });
  if (!u || !(await bcrypt.compare(str(req.body.password), u.hash))) return res.status(401).json({ error: "Wrong email or password." });
  setCookie(res, u);
  res.json(pub(u));
}));
app.post("/api/logout", (req, res) => { res.clearCookie("token"); res.json({ ok: true }); });
app.get("/api/me", (req, res) => res.json({ user: req.user ? pub(req.user) : null }));

// ---- host: many parties, each with its own invite list ----
const partyFields = (b) => ({ celebrant: str(b.celebrant), age: b.age ? parseInt(b.age, 10) : undefined, date: str(b.date), time: str(b.time), venue: str(b.venue), message: str(b.message) });

app.get("/api/parties", auth, wrap(async (req, res) => {
  const parties = await Party.find({ host: req.user._id }).sort({ date: 1, time: 1 }).lean();
  const invites = await Invite.find({ party: { $in: parties.map((p) => p._id) } }).sort({ createdAt: 1 }).lean();
  const unread = await unreadByInvite(invites.map((i) => i._id), req.user._id);
  res.json(parties.map((p) => ({
    ...p, inviteUrl: inviteUrl(req, p), isPast: isPast(p),
    invites: invites.filter((i) => String(i.party) === String(p._id)).map((i) => ({ ...i, unread: unread[String(i._id)] || 0 })),
  })));
}));

app.post("/api/parties", auth, wrap(async (req, res) => {
  const f = partyFields(req.body);
  const bad = checkParty(f);
  if (bad) return res.status(400).json({ error: bad });
  const p = await Party.create({ ...f, host: req.user._id, inviteCode: newCode() });
  res.status(201).json({ ...p.toObject(), inviteUrl: inviteUrl(req, p), isPast: false, invites: [] });
}));

// Edit a party (upcoming parties only). Guests can be told about a change to the date, time or venue.
app.put("/api/parties/:id", auth, wrap(async (req, res) => {
  const p = await Party.findOne({ _id: req.params.id, host: req.user._id });
  if (!p) return res.status(404).json({ error: "Party not found." });
  if (isPast(p)) return res.status(400).json({ error: PAST_MSG });
  const f = partyFields(req.body);
  const bad = checkParty(f);
  if (bad) return res.status(400).json({ error: bad });
  const changed = p.date !== f.date || (p.time || "") !== f.time || (p.venue || "") !== f.venue;
  p.set(f);
  await p.save();
  let notified = 0;
  if (changed && req.body.notify !== false) {
    const invs = await Invite.find({ party: p._id }).select("_id").lean();
    if (invs.length) {
      const text = "📝 Party details updated for " + p.celebrant + "'s birthday party: " + when(p) + ".";
      await Message.insertMany(invs.map((i) => ({ invite: i._id, from: req.user._id, text })));
      notified = invs.length;
    }
  }
  res.json({ ...p.toObject(), inviteUrl: inviteUrl(req, p), isPast: isPast(p), notified });
}));

// Reminder: sends a message to every guest who has not answered yet (shows as an unread message for them).
const REMIND_EVERY_MS = 6 * 3600e3;
app.post("/api/parties/:id/remind", auth, wrap(async (req, res) => {
  const p = await Party.findOne({ _id: req.params.id, host: req.user._id });
  if (!p) return res.status(404).json({ error: "Party not found." });
  if (isPast(p)) return res.status(400).json({ error: PAST_MSG });
  if (p.lastReminderAt && Date.now() - p.lastReminderAt.getTime() < REMIND_EVERY_MS) return res.status(429).json({ error: "You already sent a reminder in the last 6 hours. Try again later." });
  const pending = await Invite.find({ party: p._id, status: "Pending" }).select("_id").lean();
  if (!pending.length) return res.status(400).json({ error: "Everyone has already answered." });
  const text = "🔔 Reminder: " + p.celebrant + "'s birthday party is on " + when(p) + ". Please confirm or decline your invitation.";
  await Message.insertMany(pending.map((i) => ({ invite: i._id, from: req.user._id, text })));
  p.lastReminderAt = new Date();
  await p.save();
  res.json({ sent: pending.length });
}));

app.delete("/api/parties/:id", auth, wrap(async (req, res) => {
  const p = await Party.findOne({ _id: req.params.id, host: req.user._id });
  if (!p) return res.status(404).json({ error: "Party not found." });
  const ids = (await Invite.find({ party: p._id }).select("_id").lean()).map((i) => i._id);
  await Message.deleteMany({ invite: { $in: ids } });
  await Invite.deleteMany({ party: p._id });
  await p.deleteOne();
  res.json({ ok: true });
}));

app.post("/api/parties/:id/invites", auth, wrap(async (req, res) => {
  const p = await Party.findOne({ _id: req.params.id, host: req.user._id });
  if (!p) return res.status(404).json({ error: "Party not found." });
  if (isPast(p)) return res.status(400).json({ error: "This party has already happened, so you can't invite more guests." });
  const name = str(req.body.name), email = str(req.body.email).toLowerCase();
  if (!name) return res.status(400).json({ error: "Enter the guest’s name." });
  if (!EMAIL.test(email)) return res.status(400).json({ error: "Enter the guest’s email. They use it to see the invitation." });
  if (await Invite.exists({ party: p._id, email })) return res.status(409).json({ error: "That person is already invited to this party." });
  res.status(201).json(await Invite.create({ party: p._id, name, email }));
}));

app.delete("/api/invites/:id", auth, wrap(async (req, res) => {
  const i = await Invite.findById(req.params.id);
  const p = i && (await Party.findOne({ _id: i.party, host: req.user._id }));
  if (p) {
    if (isPast(p)) return res.status(400).json({ error: "This party has already happened, so its guest list is locked." });
    await Message.deleteMany({ invite: i._id });
    await i.deleteOne();
  }
  res.json({ ok: true });
}));

// Host seats a guest at a table. Send an empty value to clear it.
app.patch("/api/invites/:id/table", auth, wrap(async (req, res) => {
  const i = await Invite.findById(req.params.id);
  const p = i && (await Party.findOne({ _id: i.party, host: req.user._id }));
  if (!p) return res.status(404).json({ error: "Guest not found." });
  if (isPast(p)) return res.status(400).json({ error: "This party has already happened, so tables can't be changed." });
  const table = str(req.body.table);
  if (table.length > 10) return res.status(400).json({ error: "Table number can be up to 10 characters." });
  i.table = table;
  await i.save();
  res.json({ _id: i._id, table: i.table });
}));

// ---- guest: join through an invite link ----
// Anyone with the link can see the party details (no login needed)...
app.get("/api/join/:code", wrap(async (req, res) => {
  const p = await Party.findOne({ inviteCode: req.params.code }).populate("host", "name").lean();
  if (!p) return res.status(404).json({ error: "This invite link is not valid. Ask the host for a new one." });
  res.json({ celebrant: p.celebrant, age: p.age, date: p.date, time: p.time, venue: p.venue, message: p.message, hostName: p.host ? p.host.name : "the host", isPast: isPast(p) });
}));

// ...and a logged-in guest is added to the guest list with their account name and email.
app.post("/api/join/:code", auth, wrap(async (req, res) => {
  const p = await Party.findOne({ inviteCode: req.params.code });
  if (!p) return res.status(404).json({ error: "This invite link is not valid. Ask the host for a new one." });
  if (isPast(p)) return res.status(400).json({ error: "This party has already happened, so it can't take new guests." });
  if (String(p.host) === String(req.user._id)) return res.status(400).json({ error: "This is your own party. Share the link with your guests instead." });
  const inv = await Invite.findOneAndUpdate(
    { party: p._id, email: req.user.email },
    { $setOnInsert: { name: req.user.name } },
    { upsert: true, new: true }
  );
  res.status(201).json({ _id: inv._id, status: inv.status });
}));

// ---- guest: invitations sent to my account email ----
app.get("/api/invitations", auth, wrap(async (req, res) => {
  const invites = await Invite.find({ email: req.user.email }).populate({ path: "party", populate: { path: "host", select: "name" } }).sort({ createdAt: -1 }).lean();
  const unread = await unreadByInvite(invites.map((i) => i._id), req.user._id);
  res.json(invites.filter((i) => i.party).map((i) => ({
    _id: i._id, status: i.status, table: i.table || "", respondedAt: i.respondedAt, unread: unread[String(i._id)] || 0,
    party: { celebrant: i.party.celebrant, age: i.party.age, date: i.party.date, time: i.party.time, venue: i.party.venue, message: i.party.message, isPast: isPast(i.party) },
    invitedBy: i.party.host ? i.party.host.name : "the host",
  })));
}));

app.post("/api/invitations/:id/respond", auth, wrap(async (req, res) => {
  const status = req.body.response;
  if (!["Confirmed", "Declined"].includes(status)) return res.status(400).json({ error: "Choose confirm or decline." });
  const i = await Invite.findOne({ _id: req.params.id, email: req.user.email }).populate("party");
  if (!i || !i.party) return res.status(404).json({ error: "Invitation not found." });
  if (isPast(i.party)) return res.status(400).json({ error: "This party has already happened, so your answer can't be changed." });
  i.status = status;
  i.respondedAt = new Date();
  await i.save();
  res.json({ _id: i._id, status: i.status });
}));

// ---- messages: host <-> guest, one private thread per invite ----
// Only the party's host and the invited guest (matched by account email) may open a thread.
async function threadAccess(req, inviteId) {
  const inv = await Invite.findById(inviteId).populate("party");
  if (!inv || !inv.party) return null;
  const isHost = String(inv.party.host) === String(req.user._id);
  const isGuest = inv.email === req.user.email;
  return isHost || isGuest ? { inv, isHost } : null;
}

// Simple in-memory limit: 20 messages per minute per user.
const sendLog = new Map();
function tooFast(userId) {
  const now = Date.now(), key = String(userId);
  const recent = (sendLog.get(key) || []).filter((t) => now - t < 60000);
  if (recent.length >= 20) { sendLog.set(key, recent); return true; }
  recent.push(now); sendLog.set(key, recent);
  return false;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of sendLog) if (!v.some((t) => now - t < 60000)) sendLog.delete(k); }, 5 * 60000).unref();

app.get("/api/invites/:id/messages", auth, wrap(async (req, res) => {
  const access = await threadAccess(req, req.params.id);
  if (!access) return res.status(404).json({ error: "Conversation not found." });
  const msgs = await Message.find({ invite: access.inv._id }).sort({ createdAt: 1 }).limit(500).populate("from", "name").lean();
  await Message.updateMany({ invite: access.inv._id, from: { $ne: req.user._id }, readByRecipient: false }, { readByRecipient: true });
  res.json(msgs.map((m) => ({
    _id: m._id, text: m.text, createdAt: m.createdAt,
    fromName: m.from ? m.from.name : "Former user",
    mine: !!m.from && String(m.from._id) === String(req.user._id),
  })));
}));

app.post("/api/invites/:id/messages", auth, wrap(async (req, res) => {
  const access = await threadAccess(req, req.params.id);
  if (!access) return res.status(404).json({ error: "Conversation not found." });
  const text = str(req.body.text);
  if (!text) return res.status(400).json({ error: "Type a message first." });
  if (text.length > 1000) return res.status(400).json({ error: "Messages can be up to 1000 characters." });
  if (tooFast(req.user._id)) return res.status(429).json({ error: "You’re sending messages too quickly. Wait a moment." });
  const m = await Message.create({ invite: access.inv._id, from: req.user._id, text });
  res.status(201).json({ _id: m._id, text: m.text, createdAt: m.createdAt, fromName: req.user.name, mine: true });
}));

// The invite page is the same single-page app; it reads the code from the address.
app.get("/join/:code", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

// Parties created before invite links existed get a code once, at startup.
async function backfillInviteCodes() {
  const old = await Party.find({ inviteCode: { $exists: false } }).select("_id").lean();
  for (const p of old) await Party.updateOne({ _id: p._id }, { $set: { inviteCode: newCode() } });
}

const PORT = process.env.PORT || 3000;
mongoose.connect(process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/party_invites")
  .then(() => backfillInviteCodes())
  .then(() => app.listen(PORT, () => console.log("Running at http://localhost:" + PORT)))
  .catch((e) => { console.error("Could not connect to MongoDB:", e.message); process.exit(1); });
