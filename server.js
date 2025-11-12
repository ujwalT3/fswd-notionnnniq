require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const path = require('path');
const cors = require('cors');
const multer = require('multer');
const mammoth = require('mammoth');
const pdfParse = require('pdf-parse');

// ---- Config ----
const app = express();
const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/notioniq';
// Pick one of the models you pulled with Ollama:
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'llama3.2:3b-instruct';
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';

// ---- DB ----
mongoose.connect(MONGODB_URI)
  .then(() => console.log('✅ MongoDB connected'))
  .catch(err => console.error('❌ MongoDB error:', err));

const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, trim: true, minlength: 3 },
  email: { type: String, required: true, unique: true, trim: true, lowercase: true },
  password: { type: String, required: true, minlength: 6 },
  createdAt: { type: Date, default: Date.now }
});
userSchema.pre('save', async function(next){ if(!this.isModified('password')) return next(); this.password = await bcrypt.hash(this.password, 10); next(); });
userSchema.methods.comparePassword = async function(p){ return bcrypt.compare(p, this.password); };
const User = mongoose.model('User', userSchema);

// ---- Middleware ----
app.use(cors({
  origin: ['http://127.0.0.1:5500','http://localhost:5500','http://127.0.0.1:3000','http://localhost:3000'],
  credentials: true
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  secret: process.env.SESSION_SECRET || 'change-me',
  resave: false,
  saveUninitialized: false,
  store: MongoStore.create({ mongoUrl: MONGODB_URI, touchAfter: 24*3600 }),
  cookie: { maxAge: 1000*60*60*24, httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax' }
}));

// ---- File upload: .txt, .docx, .pdf ----
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const SUPPORTED = ['text/plain', 'application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'];

app.post('/api/extract-text', upload.single('file'), async (req, res) => {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ success:false, message:'No file uploaded' });
    if (!SUPPORTED.includes(file.mimetype)) return res.status(400).json({ success:false, message:'Only .txt, .docx, .pdf are supported' });

    let text = '';
    if (file.mimetype === 'text/plain') {
      text = file.buffer.toString('utf8');
    } else if (file.mimetype.includes('wordprocessingml')) {
      const result = await mammoth.extractRawText({ buffer: file.buffer });
      text = result.value || '';
    } else {
      const data = await pdfParse(file.buffer);
      text = data.text || '';
    }
    text = (text || '').replace(/\s+/g, ' ').trim();
    if (!text) return res.status(400).json({ success:false, message:'Could not read text from file' });
    res.json({ success:true, text });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success:false, message:'Failed to extract text' });
  }
});

// ---- Ollama helpers ----
function prepNotes(raw){
  if (!raw) return '';
  let t = String(raw).replace(/\s+/g, ' ').trim();
  const MAX_CHARS = 12000;
  if (t.length > MAX_CHARS) t = t.slice(0, MAX_CHARS);
  return t;
}

async function callOllama(system, user){
  // Node 18+ has global fetch
  const resp = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type':'application/json' },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ],
      stream: false // get one JSON response
    })
  });
  if (!resp.ok) {
    const t = await resp.text().catch(()=> '');
    throw new Error(`Ollama error (${resp.status}): ${t || resp.statusText}`);
  }
  const data = await resp.json();
  // Ollama returns { message: { role, content }, ... }
  const content = data?.message?.content || '';
  if (!content) throw new Error('Empty response from Ollama');
  return content;
}

function extractJSON(str){
  const m = str.match(/```json\s*([\s\S]*?)\s*```/i)
         || str.match(/```([\s\S]*?)```/i)
         || str.match(/(\[[\s\S]*\]|\{[\s\S]*\})/);
  const candidate = m ? (m[1] || m[0]) : str;
  try { return JSON.parse(candidate); } catch { return null; }
}

// ---- AI: analyze ----
app.post('/api/analyze', async (req, res) => {
  try {
    const notes = prepNotes(req.body?.notes || '');
    if (notes.length < 50) return res.status(400).json({ success:false, message:'Please provide at least 50 characters of notes' });

    const system = 'You extract study highlights. Always return VALID JSON only.';
    const user = `Analyze these study notes and extract exactly 7 important, concise key points (10–150 chars each).
Return ONLY a JSON array of strings. No extra text.
Notes:
${notes}`;

    const raw = await callOllama(system, user);
    let arr = extractJSON(raw);
    if (!Array.isArray(arr)) {
      arr = String(raw).split('\n').map(l => l.replace(/^[-•*\d.]+\s*/, '').trim()).filter(Boolean).slice(0,7);
    }
    const points = arr.map(x => typeof x === 'string' ? x.trim() : String(x)).filter(Boolean).slice(0,7);
    if (!points.length) throw new Error('Failed to parse key points');
    res.json({ success:true, points });
  } catch (e) {
    console.error('Analyze error:', e);
    res.status(500).json({ success:false, message:`Analyze error: ${e.message}` });
  }
});

// ---- AI: quiz ----
app.post('/api/generate-quiz', async (req, res) => {
  try {
    const notes = prepNotes(req.body?.notes || '');
    if (notes.length < 50) return res.status(400).json({ success:false, message:'Please provide at least 50 characters of notes' });

    const system = 'You create multiple-choice quizzes for students. Return only VALID JSON.';
    const user = `Based on these study notes, generate exactly 5 multiple-choice questions.
Each item fields: "question" (string), "options" (array of 4), "answer" (exactly one of the options), "explanation" (1–2 sentences).
Return ONLY a JSON array of objects in this schema.
Notes:
${notes}`;

    const raw = await callOllama(system, user);
    const arr = extractJSON(raw);
    if (!Array.isArray(arr)) throw new Error('Failed to parse quiz JSON');

    const cleaned = arr.slice(0,5).map((q,i)=>{
      const question = String(q?.question || `Question ${i+1}`).trim();
      let options = Array.isArray(q?.options) ? q.options.map(String) : [];
      if (options.length !== 4) {
        options = options.slice(0,4);
        while (options.length < 4) options.push(`Option ${options.length+1}`);
      }
      let answer = String(q?.answer || options[0]).trim();
      if (!options.includes(answer)) answer = options[0];
      const explanation = String(q?.explanation || 'Answer chosen based on the notes.').trim();
      return { question, options, answer, explanation };
    });

    res.json({ success:true, questions: cleaned });
  } catch (e) {
    console.error('Quiz error:', e);
    res.status(500).json({ success:false, message:`Quiz error: ${e.message}` });
  }
});

// ---- Auth ----
app.post('/api/signup', async (req, res) => {
  try {
    const {username,email,password} = req.body;
    if (!username || !email || !password) return res.status(400).json({ success:false, message:'All fields are required' });
    const existing = await User.findOne({ $or:[{email},{username}] });
    if (existing) return res.status(400).json({ success:false, message:'Username or email already exists' });
    const user = await new User({ username,email,password }).save();
    req.session.userId = user._id; req.session.username = user.username;
    res.status(201).json({ success:true, message:'Account created successfully', user:{ username:user.username, email:user.email }});
  } catch (e) {
    console.error('Signup error:', e);
    res.status(500).json({ success:false, message:'Server error. Please try again.' });
  }
});

app.post('/api/signin', async (req, res) => {
  try {
    const {email,password} = req.body;
    if (!email || !password) return res.status(400).json({ success:false, message:'Email and password are required' });
    const user = await User.findOne({ email });
    if (!user) return res.status(401).json({ success:false, message:'Invalid email or password' });
    const ok = await user.comparePassword(password);
    if (!ok) return res.status(401).json({ success:false, message:'Invalid email or password' });
    req.session.userId = user._id; req.session.username = user.username;
    res.json({ success:true, message:'Signed in successfully', user:{ username:user.username, email:user.email }});
  } catch (e) {
    console.error('Signin error:', e);
    res.status(500).json({ success:false, message:'Server error. Please try again.' });
  }
});

// ---- Diagnostics ----
app.get('/api/health', (_req,res) => {
  const state = mongoose.connection.readyState;
  res.json({ db: state === 1 ? 'connected' : 'not-connected', ollamaModel: OLLAMA_MODEL });
});
app.get('/', (_req,res) => res.send('Notion IQ API (Ollama) running'));

app.listen(PORT, () => console.log(`🚀 API on http://127.0.0.1:${PORT} (Model: ${OLLAMA_MODEL})`));
