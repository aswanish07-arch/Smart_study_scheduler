require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const fs = require('fs').promises;
const path = require('path');

const app = express();
const PORT = 3000;
const JWT_SECRET = 'your-secret-key-change-in-production';
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const PENDING_FILE = path.join(DATA_DIR, 'pending_verifications.json');
const SUBJECTS_FILE = path.join(DATA_DIR, 'subjects.json');
const SCHEDULES_FILE = path.join(DATA_DIR, 'schedules.json');
const PROGRESS_FILE = path.join(DATA_DIR, 'progress.json');
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');

// Middleware
app.use(cors());
app.use(bodyParser.json());
app.use(express.static('public'));
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB
});

// Initialize data directory and files
async function initializeData() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    
    const files = [
      { path: USERS_FILE, default: [] },
      { path: SUBJECTS_FILE, default: {} },
      { path: SCHEDULES_FILE, default: {} },
      { path: PROGRESS_FILE, default: {} },
      { path: TASKS_FILE, default: {} }
      ,{ path: PENDING_FILE, default: [] }
    ];
    
    for (const file of files) {
      try {
        await fs.access(file.path);
      } catch {
        await fs.writeFile(file.path, JSON.stringify(file.default, null, 2));
      }
    }
  } catch (error) {
    console.error('Error initializing data:', error);
  }
}

function generateOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function hashOtp(otp, email) {
  return crypto.createHash('sha256').update(`${otp}:${String(email || '').toLowerCase()}`).digest('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function minutesFromNow(mins) {
  return new Date(Date.now() + mins * 60 * 1000).toISOString();
}

function isExpired(iso) {
  const t = new Date(iso).getTime();
  return isNaN(t) || t <= Date.now();
}

function getMailer() {
  const host = process.env.SMTP_HOST;
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass }
  });
}

async function sendOtpEmail(toEmail, otp) {
  const mailer = getMailer();
  if (!mailer) {
    console.log(`[OTP] Email not configured. OTP for ${toEmail}: ${otp}`);
    return;
  }
  const from = process.env.SMTP_FROM || process.env.SMTP_USER;
  try {
    await mailer.sendMail({
      from,
      to: toEmail,
      subject: 'Your Smart Study Scheduler OTP',
      text: `Your OTP is ${otp}. It expires in 10 minutes.`
    });
  } catch (err) {
    const msg = err && err.message ? err.message : String(err || 'Unknown email error');
    throw new Error(`SMTP send failed: ${msg}`);
  }
}

// Authentication middleware
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }
    req.user = user;
    next();
  });
}

// Helper functions for file operations
async function readJSON(filePath) {
  try {
    const data = await fs.readFile(filePath, 'utf8');
    return JSON.parse(data);
  } catch (error) {
    return null;
  }
}

async function writeJSON(filePath, data) {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2));
}

function formatLocalDate(dateInput) {
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const DIFFICULTY_LEVELS = new Set(['easy', 'medium', 'hard']);

function normalizeDifficulty(d) {
  const x = String(d || 'medium').toLowerCase();
  return DIFFICULTY_LEVELS.has(x) ? x : 'medium';
}

/** Priority 1 = highest (schedule first). Derived from deadline proximity and difficulty. */
function computePriorityFromDeadlineAndDifficulty(deadlineStr, difficulty) {
  const diff = normalizeDifficulty(difficulty);
  if (!deadlineStr) {
    if (diff === 'hard') return 1;
    if (diff === 'easy') return 3;
    return 2;
  }
  const end = new Date(deadlineStr);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  end.setHours(0, 0, 0, 0);
  const days = Math.floor((end.getTime() - start.getTime()) / 86400000);
  const d = days < 0 ? 0 : days;

  let p0;
  if (d <= 3) p0 = 1;
  else if (d <= 7) p0 = 2;
  else if (d <= 14) p0 = 3;
  else if (d <= 30) p0 = 4;
  else p0 = 5;

  if (diff === 'hard') return Math.max(1, p0 - 1);
  if (diff === 'easy') return Math.min(5, p0 + 1);
  return p0;
}

function normalizeStudyWindows(studyWindows, fallbackStartHour, availableHours) {
  const windows = Array.isArray(studyWindows) ? studyWindows : [];
  const normalized = windows
    .map(w => {
      const h = Math.max(0, parseFloat(w?.hours) || 0);
      const t = parseStartTimeToHours(w?.startTime);
      return { hours: h, startTimeHours: t };
    })
    .filter(w => w.hours > 0)
    .sort((a, b) => a.startTimeHours - b.startTimeHours);

  if (normalized.length > 0) return normalized;
  return [{ hours: Math.max(0, parseFloat(availableHours) || 0), startTimeHours: fallbackStartHour }];
}

function enrichSubject(subject) {
  if (!subject) return subject;
  const difficulty = normalizeDifficulty(subject.difficulty);
  const mergedTopics = Array.from(new Set([
    ...((subject.topics || []).map(t => String(t || '').trim()).filter(Boolean)),
    ...extractTopicsFromSyllabusText(subject.syllabusText || '')
  ]));
  const priority = computePriorityFromDeadlineAndDifficulty(subject.deadline, difficulty);
  return { ...subject, difficulty, priority, topics: mergedTopics };
}

function enrichSubjectList(list) {
  return (list || []).map(enrichSubject);
}

function buildSubjectMap(userSubjects) {
  const map = {};
  for (const subject of (userSubjects || [])) {
    map[subject.id] = subject;
  }
  return map;
}

function cleanText(text) {
  return String(text || '')
    .replace(/\r/g, '\n')
    .replace(/[^\w\s.,:;()\-\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text) {
  return cleanText(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map(t => t.trim())
    .filter(t => t.length >= 3);
}

function extractTopicsFromSyllabusText(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];

  const chunks = raw
    .split(/\n|;|\u2022|•|\t|,/)
    .map(s => s.trim())
    .filter(Boolean);

  const topicCandidates = [];
  for (const line of chunks) {
    const cleaned = line
      .replace(/^\d+(\.\d+)*[\)\].-]?\s*/g, '')
      .replace(/^(unit|chapter|module|topic)\s*\d*[:\-]?\s*/i, '')
      .trim();
    if (!cleaned) continue;
    if (cleaned.length < 3 || cleaned.length > 80) continue;
    if (tokenize(cleaned).length === 0) continue;
    topicCandidates.push(cleaned);
  }

  return Array.from(new Set(topicCandidates)).slice(0, 120);
}

function mergeTopics(manualTopics, syllabusText) {
  const fromManual = Array.isArray(manualTopics)
    ? manualTopics.map(t => String(t || '').trim()).filter(Boolean)
    : String(manualTopics || '')
        .split(',')
        .map(t => t.trim())
        .filter(Boolean);
  const fromSyllabus = extractTopicsFromSyllabusText(syllabusText);
  return Array.from(new Set([...fromManual, ...fromSyllabus]));
}

function estimateTaskHoursFromDetails(title, notes, type, subject) {
  const details = cleanText(`${title || ''} ${notes || ''}`);
  const detailsTokens = tokenize(details);
  const tokenSet = new Set(detailsTokens);

  const topics = (subject?.topics || []).map(t => String(t || '').trim()).filter(Boolean);
  let matchedTopics = 0;
  for (const topic of topics) {
    const topicTokens = tokenize(topic);
    if (topicTokens.length === 0) continue;
    const overlap = topicTokens.filter(tok => tokenSet.has(tok)).length;
    const ratio = overlap / topicTokens.length;
    if (ratio >= 0.5 || overlap >= 2) matchedTopics += 1;
  }

  const typeBase = {
    homework: 1.5,
    assignment: 2.5,
    test: 3.5,
    project: 4.5,
    other: 2
  }[normalizeTaskType(type)] || 2;

  const difficultyFactor = {
    easy: 0.9,
    medium: 1.1,
    hard: 1.35
  }[normalizeDifficulty(subject?.difficulty)] || 1.1;

  const depthSignals = [
    'all chapters', 'full syllabus', 'comprehensive', 'long answer',
    'derivation', 'project report', 'case study'
  ];
  const depthBoost = depthSignals.some(s => details.toLowerCase().includes(s)) ? 1.5 : 0;

  const topicHours = matchedTopics > 0 ? Math.min(8, matchedTopics * 0.75) : 0.75;
  const lengthBoost = Math.min(2, Math.floor(detailsTokens.length / 30) * 0.5);
  const estimated = (typeBase + topicHours + lengthBoost + depthBoost) * difficultyFactor;
  return Math.max(0.5, Math.round(estimated * 2) / 2);
}

function normalizeTaskType(type) {
  const x = String(type || 'other').toLowerCase();
  if (['test', 'assignment', 'homework', 'project', 'other'].includes(x)) return x;
  return 'other';
}

function enrichTask(task, subjectMap) {
  const subject = (task && task.subjectId) ? subjectMap[task.subjectId] : null;
  return {
    ...task,
    type: normalizeTaskType(task?.type),
    estimatedHours: Math.max(0.5, parseFloat(task?.estimatedHours) || 0.5),
    subjectName: subject ? subject.name : null,
    subjectPriority: subject ? subject.priority : 3,
    subjectDifficulty: subject ? subject.difficulty : 'medium'
  };
}

function enrichTaskList(tasks, userSubjects) {
  const subjectMap = buildSubjectMap(userSubjects);
  return (tasks || []).map(task => enrichTask(task, subjectMap));
}

function roundToHalf(x) {
  return Math.round(x * 2) / 2;
}

function buildStudyItems(userSubjects, userTasks) {
  const items = [];

  // 1) Task items (due-date driven)
  for (const t of (userTasks || [])) {
    if (t.completed) continue;
    if (!t.subjectId || !t.subjectName) continue;
    const hours = Math.max(0, parseFloat(t.estimatedHours) || 0);
    if (hours <= 0) continue;
    items.push({
      id: `task:${t.id}`,
      kind: 'task',
      taskId: t.id,
      taskTitle: t.title,
      taskType: t.type,
      dueDate: t.dueDate,
      subjectId: t.subjectId,
      subjectName: t.subjectName,
      subjectPriority: t.subjectPriority || 3,
      hours
    });
  }

  // 2) Subject/topic study items (estimatedHours driven)
  for (const s of (userSubjects || [])) {
    const total = Math.max(0, parseFloat(s.estimatedHours) || 0);
    if (total <= 0) continue;

    const topics = (s.topics || []).map(t => String(t || '').trim()).filter(Boolean);
    if (topics.length === 0) {
      items.push({
        id: `subject:${s.id}:general`,
        kind: 'topic',
        subjectId: s.id,
        subjectName: s.name,
        subjectPriority: s.priority || 3,
        topic: null,
        hours: roundToHalf(total)
      });
      continue;
    }

    const per = total / topics.length;
    let allocated = 0;
    topics.forEach((topic, idx) => {
      let h = roundToHalf(per);
      // keep sum close to total
      if (idx === topics.length - 1) {
        h = roundToHalf(Math.max(0, total - allocated));
      }
      allocated += h;
      if (h <= 0) return;
      items.push({
        id: `subject:${s.id}:topic:${idx}`,
        kind: 'topic',
        subjectId: s.id,
        subjectName: s.name,
        subjectPriority: s.priority || 3,
        topic,
        hours: h
      });
    });
  }

  return items;
}

// Auth Routes
// Step 1: request OTP (verify email first)
app.post('/api/register/request-otp', async (req, res) => {
  try {
    const { username, email } = req.body;
    
    if (!username || !email) {
      return res.status(400).json({ error: 'Username and email are required' });
    }

    const users = await readJSON(USERS_FILE) || [];
    
    if (users.find(u => u.username === username || u.email === email)) {
      return res.status(400).json({ error: 'Username or email already exists' });
    }

    const pending = await readJSON(PENDING_FILE) || [];
    const cleaned = pending.filter(p => !isExpired(p.expiresAt));
    const otp = generateOtp();

    // replace existing register OTP request for same user/email
    const next = cleaned.filter(
      p => !(p.purpose === 'register' && (p.email === email || p.username === username))
    );
    next.push({
      id: Date.now().toString(),
      purpose: 'register',
      username,
      email,
      otpHash: hashOtp(otp, email),
      expiresAt: minutesFromNow(10),
      createdAt: nowIso()
    });
    await writeJSON(PENDING_FILE, next);

    // Keep registration OTP errors generic
    await sendOtpEmail(email, otp);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to send OTP' });
  }
});

// Step 2: verify OTP and set password to create the account
app.post('/api/register/verify-otp', async (req, res) => {
  try {
    const { username, email, otp, password } = req.body;

    if (!username || !email || !otp || !password) {
      return res.status(400).json({ error: 'Username, email, otp, and password are required' });
    }

    const users = await readJSON(USERS_FILE) || [];
    if (users.find(u => u.username === username || u.email === email)) {
      return res.status(400).json({ error: 'Username or email already exists' });
    }

    const pending = await readJSON(PENDING_FILE) || [];
    const cleaned = pending.filter(p => !isExpired(p.expiresAt));
    const match = cleaned.find(
      p => p.purpose === 'register' && p.email === email && p.username === username
    );
    if (!match) {
      await writeJSON(PENDING_FILE, cleaned);
      return res.status(400).json({ error: 'OTP not requested or expired' });
    }

    const providedHash = hashOtp(String(otp).trim(), email);
    if (providedHash !== match.otpHash) {
      return res.status(400).json({ error: 'Invalid OTP' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const newUser = {
      id: Date.now().toString(),
      username,
      email,
      password: hashedPassword,
      createdAt: nowIso(),
      emailVerifiedAt: nowIso()
    };

    users.push(newUser);
    await writeJSON(USERS_FILE, users);

    const remaining = cleaned.filter(p => p.id !== match.id);
    await writeJSON(PENDING_FILE, remaining);

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to verify OTP' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const users = await readJSON(USERS_FILE) || [];
    const user = users.find(u => u.username === username);

    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET);
    res.json({ token, user: { id: user.id, username: user.username, email: user.email } });
  } catch (error) {
    res.status(500).json({ error: 'Login failed' });
  }
});

// Forgot password flow (OTP via email)
app.post('/api/forgot-password/request-otp', async (req, res) => {
  try {
    const { username, email } = req.body;

    if (!username || !email) {
      return res.status(400).json({ error: 'Username and email are required' });
    }

    const users = await readJSON(USERS_FILE) || [];
    const user = users.find(u => u.username === username && u.email === email);
    if (!user) {
      return res.status(404).json({ error: 'No account found for this username and email' });
    }

    const pending = await readJSON(PENDING_FILE) || [];
    const cleaned = pending.filter(p => !isExpired(p.expiresAt));
    const otp = generateOtp();
    const next = cleaned.filter(
      p => !(p.purpose === 'forgot' && p.username === username && p.email === email)
    );
    next.push({
      id: Date.now().toString(),
      purpose: 'forgot',
      username,
      email,
      otpHash: hashOtp(otp, email),
      expiresAt: minutesFromNow(10),
      createdAt: nowIso()
    });
    await writeJSON(PENDING_FILE, next);

    try {
      await sendOtpEmail(email, otp);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to send OTP' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to send OTP' });
  }
});

app.post('/api/forgot-password/verify-otp', async (req, res) => {
  try {
    const { username, email, otp, newPassword } = req.body;

    if (!username || !email || !otp || !newPassword) {
      return res.status(400).json({ error: 'Username, email, otp and newPassword are required' });
    }

    const users = await readJSON(USERS_FILE) || [];
    const index = users.findIndex(u => u.username === username && u.email === email);
    if (index === -1) {
      return res.status(404).json({ error: 'No account found for this username and email' });
    }

    const pending = await readJSON(PENDING_FILE) || [];
    const cleaned = pending.filter(p => !isExpired(p.expiresAt));
    const match = cleaned.find(
      p => p.purpose === 'forgot' && p.username === username && p.email === email
    );
    if (!match) {
      await writeJSON(PENDING_FILE, cleaned);
      return res.status(400).json({ error: 'OTP not requested or expired' });
    }

    const providedHash = hashOtp(String(otp).trim(), email);
    if (providedHash !== match.otpHash) {
      return res.status(400).json({ error: 'Invalid OTP' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    users[index].password = hashedPassword;
    users[index].passwordUpdatedAt = nowIso();
    await writeJSON(USERS_FILE, users);

    const remaining = cleaned.filter(p => p.id !== match.id);
    await writeJSON(PENDING_FILE, remaining);

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// Subject Routes
app.get('/api/subjects', authenticateToken, async (req, res) => {
  try {
    const subjects = await readJSON(SUBJECTS_FILE) || {};
    const userSubjects = subjects[req.user.id] || [];
    res.json(enrichSubjectList(userSubjects));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch subjects' });
  }
});

app.post('/api/subjects/syllabus-preview', authenticateToken, upload.single('syllabus'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'PDF file is required' });
    }
    if (req.file.mimetype !== 'application/pdf') {
      return res.status(400).json({ error: 'Only PDF files are supported' });
    }

    const pdf = await pdfParse(req.file.buffer);
    const syllabusText = String(pdf.text || '').trim();
    const topics = extractTopicsFromSyllabusText(syllabusText);
    res.json({
      topics,
      syllabusText,
      pageCount: pdf.numpages || 0
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to parse syllabus PDF' });
  }
});

app.post('/api/subjects', authenticateToken, async (req, res) => {
  try {
    const { name, topics, deadline, estimatedHours, difficulty, syllabusText } = req.body;
    
    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    const diff = normalizeDifficulty(difficulty);
    const mergedTopics = mergeTopics(topics, syllabusText);
    const priority = computePriorityFromDeadlineAndDifficulty(deadline || null, diff);

    const subjects = await readJSON(SUBJECTS_FILE) || {};
    const userSubjects = subjects[req.user.id] || [];
    
    const newSubject = {
      id: Date.now().toString(),
      name,
      topics: mergedTopics,
      syllabusText: String(syllabusText || ''),
      difficulty: diff,
      priority,
      deadline: deadline || null,
      estimatedHours: parseFloat(estimatedHours) || 0,
      createdAt: new Date().toISOString()
    };

    userSubjects.push(newSubject);
    subjects[req.user.id] = userSubjects;
    await writeJSON(SUBJECTS_FILE, subjects);

    res.json(newSubject);
  } catch (error) {
    res.status(500).json({ error: 'Failed to create subject' });
  }
});

app.put('/api/subjects/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const subjects = await readJSON(SUBJECTS_FILE) || {};
    const userSubjects = subjects[req.user.id] || [];
    
    const index = userSubjects.findIndex(s => s.id === id);
    if (index === -1) {
      return res.status(404).json({ error: 'Subject not found' });
    }

    const merged = { ...userSubjects[index], ...req.body, id };
    delete merged.priority;
    const diff = normalizeDifficulty(merged.difficulty);
    merged.difficulty = diff;
    merged.syllabusText = String(merged.syllabusText || '');
    merged.topics = mergeTopics(merged.topics, merged.syllabusText);
    merged.priority = computePriorityFromDeadlineAndDifficulty(merged.deadline || null, diff);
    userSubjects[index] = merged;
    subjects[req.user.id] = userSubjects;
    await writeJSON(SUBJECTS_FILE, subjects);

    res.json(enrichSubject(userSubjects[index]));
  } catch (error) {
    res.status(500).json({ error: 'Failed to update subject' });
  }
});

app.delete('/api/subjects/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const subjects = await readJSON(SUBJECTS_FILE) || {};
    const userSubjects = subjects[req.user.id] || [];
    
    subjects[req.user.id] = userSubjects.filter(s => s.id !== id);
    await writeJSON(SUBJECTS_FILE, subjects);

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete subject' });
  }
});

// Schedule Generation Route
function parseStartTimeToHours(startTime) {
  if (!startTime || typeof startTime !== 'string') return 9;
  const [h, m] = startTime.trim().split(':').map(s => parseInt(s, 10) || 0);
  return (h || 9) + (m || 0) / 60;
}

app.post('/api/schedule/generate', authenticateToken, async (req, res) => {
  try {
    const { availableHours, maxSessionDuration, breakDuration, startDate, startTime, studyWindows } = req.body;
    
    const [subjects, tasks] = await Promise.all([
      readJSON(SUBJECTS_FILE) || {},
      readJSON(TASKS_FILE) || {}
    ]);
    const userSubjects = enrichSubjectList(subjects[req.user.id] || []);
    const userTasks = enrichTaskList(tasks[req.user.id] || [], userSubjects);
    
    if (userSubjects.length === 0) {
      return res.status(400).json({ error: 'No subjects found. Please add subjects first.' });
    }
    const workItems = buildStudyItems(userSubjects, userTasks);
    if (workItems.length === 0) {
      return res.status(400).json({ error: 'No schedulable work found. Add tasks and/or subject estimated hours.' });
    }

    const startHour = parseStartTimeToHours(startTime);
    const windows = normalizeStudyWindows(studyWindows, startHour, availableHours || 4);
    const dailyHours = windows.reduce((sum, w) => sum + w.hours, 0);

    const schedule = generateSchedule(
      workItems,
      dailyHours || (availableHours || 4),
      maxSessionDuration || 2,
      breakDuration || 0.5,
      startDate || formatLocalDate(new Date()),
      startHour,
      windows
    );
    schedule.items = workItems;

    const schedules = await readJSON(SCHEDULES_FILE) || {};
    schedules[req.user.id] = schedule;
    await writeJSON(SCHEDULES_FILE, schedules);

    res.json(schedule);
  } catch (error) {
    res.status(500).json({ error: 'Failed to generate schedule' });
  }
});

app.get('/api/schedule', authenticateToken, async (req, res) => {
  try {
    const schedules = await readJSON(SCHEDULES_FILE) || {};
    const userSchedule = schedules[req.user.id] || null;
    res.json(userSchedule);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch schedule' });
  }
});

// Rebalance schedule based on completed sessions (push missed work forward)
app.post('/api/schedule/rebalance', authenticateToken, async (req, res) => {
  try {
    const [schedules, subjectsMap, progressMap, tasksMap] = await Promise.all([
      readJSON(SCHEDULES_FILE) || {},
      readJSON(SUBJECTS_FILE) || {},
      readJSON(PROGRESS_FILE) || {},
      readJSON(TASKS_FILE) || {}
    ]);

    const existing = schedules[req.user.id];
    if (!existing || !existing.weekly) {
      return res.status(400).json({ error: 'No existing schedule to rebalance' });
    }

    const userSubjects = enrichSubjectList(subjectsMap[req.user.id] || []);
    if (userSubjects.length === 0) {
      return res.status(400).json({ error: 'No subjects found. Please add subjects first.' });
    }
    const userTasks = enrichTaskList(tasksMap[req.user.id] || [], userSubjects);

    const userProgress = progressMap[req.user.id] || {};

    // Compute completed hours per scheduled item from current schedule sessions
    const hoursByItem = {};
    for (const day of existing.weekly) {
      for (const session of day.sessions || []) {
        if (userProgress[session.id]?.completed && session.studyItemId) {
          hoursByItem[session.studyItemId] = (hoursByItem[session.studyItemId] || 0) + (session.duration || 0);
        }
      }
    }

    const baseItems = Array.isArray(existing.items) && existing.items.length > 0
      ? existing.items
      : buildStudyItems(userSubjects, userTasks);

    const adjustedItems = baseItems
      .map(item => {
        const done = hoursByItem[item.id] || 0;
        const remaining = Math.max(0, (item.hours || 0) - done);
        return { ...item, hours: remaining };
      })
      .filter(item => (item.hours || 0) > 0);

    if (adjustedItems.length === 0) {
      return res.status(400).json({ error: 'All scheduled study time is already completed.' });
    }

    const settings = existing.settings || {};
    const today = formatLocalDate(new Date());

    const newSchedule = generateSchedule(
      adjustedItems,
      settings.availableHours || 4,
      settings.maxSessionDuration || 2,
      settings.breakDuration || 0.5,
      today,
      settings.startTimeHours,
      settings.studyWindows
    );
    newSchedule.items = adjustedItems;

    schedules[req.user.id] = newSchedule;
    await writeJSON(SCHEDULES_FILE, schedules);

    res.json(newSchedule);
  } catch (error) {
    res.status(500).json({ error: 'Failed to rebalance schedule' });
  }
});

// Progress Routes
app.get('/api/progress', authenticateToken, async (req, res) => {
  try {
    const progress = await readJSON(PROGRESS_FILE) || {};
    const userProgress = progress[req.user.id] || {};
    res.json(userProgress);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch progress' });
  }
});

app.post('/api/progress', authenticateToken, async (req, res) => {
  try {
    const { sessionId, completed } = req.body;
    
    const progress = await readJSON(PROGRESS_FILE) || {};
    if (!progress[req.user.id]) {
      progress[req.user.id] = {};
    }
    
    progress[req.user.id][sessionId] = {
      completed: completed || false,
      updatedAt: new Date().toISOString()
    };
    
    await writeJSON(PROGRESS_FILE, progress);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update progress' });
  }
});

// Upcoming tasks (tests, homework, assignments, etc.)
app.get('/api/tasks', authenticateToken, async (req, res) => {
  try {
    const [tasks, subjects] = await Promise.all([
      readJSON(TASKS_FILE) || {},
      readJSON(SUBJECTS_FILE) || {}
    ]);
    const userTasks = tasks[req.user.id] || [];
    const userSubjects = enrichSubjectList(subjects[req.user.id] || []);
    res.json(enrichTaskList(userTasks, userSubjects));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch tasks' });
  }
});

app.post('/api/tasks', authenticateToken, async (req, res) => {
  try {
    const { title, type, dueDate, subjectId, notes } = req.body;

    if (!title || !type || !dueDate || !subjectId) {
      return res.status(400).json({ error: 'Title, type, due date, and subject are required' });
    }

    const [tasks, subjects] = await Promise.all([
      readJSON(TASKS_FILE) || {},
      readJSON(SUBJECTS_FILE) || {}
    ]);
    const userTasks = tasks[req.user.id] || [];
    const userSubjects = enrichSubjectList(subjects[req.user.id] || []);
    const subjectMap = buildSubjectMap(userSubjects);
    const selectedSubject = subjectMap[subjectId];
    if (!selectedSubject) {
      return res.status(400).json({ error: 'Selected subject does not exist' });
    }
    const estimatedHours = estimateTaskHoursFromDetails(title, notes, type, selectedSubject);

    const newTask = {
      id: Date.now().toString(),
      title,
      type: normalizeTaskType(type),
      dueDate,
      subjectId,
      estimatedHours,
      notes: notes || '',
      completed: false,
      createdAt: new Date().toISOString()
    };

    userTasks.push(newTask);
    tasks[req.user.id] = userTasks;
    await writeJSON(TASKS_FILE, tasks);

    res.json(enrichTask(newTask, subjectMap));
  } catch (error) {
    res.status(500).json({ error: 'Failed to create task' });
  }
});

app.put('/api/tasks/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const [tasks, subjects] = await Promise.all([
      readJSON(TASKS_FILE) || {},
      readJSON(SUBJECTS_FILE) || {}
    ]);
    const userTasks = tasks[req.user.id] || [];
    const userSubjects = enrichSubjectList(subjects[req.user.id] || []);
    const subjectMap = buildSubjectMap(userSubjects);

    const index = userTasks.findIndex(t => t.id === id);
    if (index === -1) {
      return res.status(404).json({ error: 'Task not found' });
    }

    const merged = { ...userTasks[index], ...req.body, id };
    if (!merged.title || !merged.type || !merged.dueDate || !merged.subjectId) {
      return res.status(400).json({ error: 'Title, type, due date, and subject are required' });
    }
    const selectedSubject = subjectMap[merged.subjectId];
    if (!selectedSubject) {
      return res.status(400).json({ error: 'Selected subject does not exist' });
    }
    merged.type = normalizeTaskType(merged.type);
    merged.estimatedHours = estimateTaskHoursFromDetails(
      merged.title,
      merged.notes,
      merged.type,
      selectedSubject
    );
    userTasks[index] = merged;
    tasks[req.user.id] = userTasks;
    await writeJSON(TASKS_FILE, tasks);

    res.json(enrichTask(userTasks[index], subjectMap));
  } catch (error) {
    res.status(500).json({ error: 'Failed to update task' });
  }
});

app.delete('/api/tasks/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const tasks = await readJSON(TASKS_FILE) || {};
    const userTasks = tasks[req.user.id] || [];

    tasks[req.user.id] = userTasks.filter(t => t.id !== id);
    await writeJSON(TASKS_FILE, tasks);

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete task' });
  }
});

// Rule-based Scheduling Algorithm: allocate sessions to tasks + topic study items
function generateSchedule(items, availableHours, maxSessionDuration, breakDuration, startDate, startTimeHours, studyWindows) {
  const startHour = startTimeHours != null && !isNaN(startTimeHours) ? startTimeHours : 9;
  const windows = normalizeStudyWindows(studyWindows, startHour, availableHours);
  const schedule = {
    daily: [],
    weekly: [],
    generatedAt: new Date().toISOString(),
    settings: {
      availableHours,
      maxSessionDuration,
      breakDuration,
      startTimeHours: startHour,
      studyWindows: windows
    }
  };

  // Sort items: due-date items first, then subject priority
  const queue = [...(items || [])].sort((a, b) => {
    const aHasDue = !!a.dueDate;
    const bHasDue = !!b.dueDate;
    if (aHasDue && bHasDue) {
      const dueCmp = new Date(a.dueDate) - new Date(b.dueDate);
      if (dueCmp !== 0) return dueCmp;
    } else if (aHasDue !== bHasDue) {
      return aHasDue ? -1 : 1;
    }
    if ((a.subjectPriority || 3) !== (b.subjectPriority || 3)) {
      return (a.subjectPriority || 3) - (b.subjectPriority || 3);
    }
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  // Calculate total hours needed from items
  const totalHours = queue.reduce((sum, it) => sum + (it.hours || 0), 0);
  
  const start = new Date(startDate);
  start.setHours(0, 0, 0, 0);

  // Generate weekly schedule (7 days)
  const weeklySchedule = [];
  let remainingHours = totalHours;
  let taskIndex = 0;
  let itemHoursRemaining = queue.length > 0 ? queue[0].hours || 0 : 0;

  for (let day = 0; day < 7; day++) {
    const currentDate = new Date(start);
    currentDate.setDate(start.getDate() + day);
    
    const daySchedule = {
      date: formatLocalDate(currentDate),
      sessions: [],
      totalHours: 0
    };

    let dayHoursUsed = 0;
    const dayDate = formatLocalDate(currentDate);

    for (const window of windows) {
      if (remainingHours <= 0 || dayHoursUsed >= availableHours) break;
      let windowHoursUsed = 0;
      let currentTime = window.startTimeHours;
      const windowHours = Math.min(window.hours, availableHours - dayHoursUsed);

      while (windowHoursUsed < windowHours && remainingHours > 0) {
      // Find next task with remaining hours and an open deadline window
      while (taskIndex < queue.length) {
        const currentItem = queue[taskIndex];
        const due = currentItem?.dueDate;
        if (itemHoursRemaining > 0 && (!due || dayDate <= due)) break;
        taskIndex++;
        if (taskIndex < queue.length) {
          itemHoursRemaining = queue[taskIndex].hours || 0;
        }
      }

      if (taskIndex >= queue.length) break;

      const item = queue[taskIndex];
      const sessionDuration = Math.min(
        maxSessionDuration,
        windowHours - windowHoursUsed,
        itemHoursRemaining,
        remainingHours
      );

      if (sessionDuration > 0) {
        const session = {
          id: `${day}-${daySchedule.sessions.length}`,
          studyItemId: item.id,
          kind: item.kind,
          subjectId: item.subjectId,
          subjectName: item.subjectName || 'Unknown subject',
          taskId: item.kind === 'task' ? item.taskId : null,
          taskTitle: item.kind === 'task' ? item.taskTitle : null,
          taskType: item.kind === 'task' ? item.taskType : null,
          dueDate: item.dueDate || null,
          topic: item.kind === 'topic' ? (item.topic || null) : null,
          startTime: formatTime(currentTime),
          endTime: formatTime(currentTime + sessionDuration),
          duration: sessionDuration,
          topics: item.kind === 'topic' && item.topic ? [item.topic] : [],
          priority: item.subjectPriority || 3
        };

        daySchedule.sessions.push(session);
        daySchedule.totalHours += sessionDuration;
        dayHoursUsed += sessionDuration;
        windowHoursUsed += sessionDuration;
        remainingHours -= sessionDuration;
        itemHoursRemaining -= sessionDuration;
        currentTime += sessionDuration;

        // Add break if not last session of the day
        if (windowHoursUsed < windowHours && remainingHours > 0) {
          currentTime += breakDuration;
        }
      } else {
        break;
      }
    }
    }

    weeklySchedule.push(daySchedule);
    if (remainingHours <= 0) break;
  }

  schedule.weekly = weeklySchedule;
  schedule.daily = weeklySchedule[0] || { date: formatLocalDate(start), sessions: [] };

  return schedule;
}

function formatTime(hours) {
  const h = Math.floor(hours) % 24;
  const m = Math.round((hours - Math.floor(hours)) * 60) % 60;
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`;
}

// Start server
initializeData().then(() => {
  app.listen(PORT, () => {
    console.log(`Smart Study Scheduler server running on http://localhost:${PORT}`);
  });
});
