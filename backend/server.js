const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');

const app = express();
app.use(express.json());
app.use(cors());

function sendToLogstash(logData) {
  fetch('http://logstash:5000', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(logData)
  })
    .then((response) => {
      if (!response.ok) {
        console.error('Logstash returned error:', response.status);
      }
    })
    .catch((error) => {
      console.error('Failed to send to Logstash:', error.message);
    });
}

function jlog(event, meta = {}) {
  const payload = {
    ts: new Date().toISOString(),
    service: 'backend',
    event,
    level: meta.level || 'info',
    message: meta.message || event,
    ...meta
  };
  console.log(JSON.stringify(payload));
  sendToLogstash(payload);
}

app.get('/health', (_req, res) => res.send('ok'));

const itemSchema = new mongoose.Schema({
  name: { type: String, required: true },
  createdAt: { type: Date, default: Date.now }
});
const Item = mongoose.model('Item', itemSchema);

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 2 },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    },
    age: { type: Number, min: 16 },
    role: { type: String, enum: ['user', 'admin'], default: 'user' }
  },
  { timestamps: true }
);
const User = mongoose.model('User', userSchema);

app.use((req, res, next) => {
  const startedAt = Date.now();
  res.on('finish', () => {
    const durationMs = Date.now() - startedAt;
    const level = res.statusCode >= 400 ? 'error' : 'info';
    jlog('http_request', {
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      duration_ms: durationMs,
      level,
      message: `${req.method} ${req.originalUrl} - ${res.statusCode} (${durationMs}ms)`
    });
  });
  next();
});

app.post('/client-log', (req, res) => {
  const body = req.body || {};
  const logPayload = {
    ts: body.ts || new Date().toISOString(),
    service: body.service || 'frontend',
    event: body.event || 'unknown',
    level: body.level || 'info',
    message: body.message || body.event || 'No message',
    ...body
  };
  console.log('Received from frontend:', JSON.stringify(logPayload));
  sendToLogstash(logPayload);
  res.sendStatus(204);
});

app.get('/api/items', async (_req, res) => {
  try {
    const items = await Item.find().sort({ createdAt: -1 });
    jlog('items_fetched', {
      count: items.length,
      level: 'info',
      message: `Fetched ${items.length} items`
    });
    res.json(items);
  } catch (error) {
    jlog('items_fetch_error', {
      error: error.message,
      level: 'error',
      message: `Failed to fetch items: ${error.message}`
    });
    res.status(500).json({ message: 'Server error' });
  }
});

app.post('/api/items', async (req, res) => {
  const itemName = req.body && req.body.name;
  if (typeof itemName !== 'string' || itemName.trim() === '') {
    return res.status(400).json({ message: 'Item name is required and cannot be empty' });
  }
  try {
    const item = await Item.create({ name: itemName.trim() });
    res.status(201).json(item);
  } catch (_error) {
    res.status(400).json({ message: 'Error adding item' });
  }
});

function userError(res, status, code, message, details) {
  const error = { code, message };
  if (details) {
    error.details = details;
  }
  return res.status(status).json({ error });
}

function validateUser(body) {
  const details = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { details: [{ field: 'body', message: 'Request body must be a JSON object' }] };
  }
  if (typeof body.name !== 'string' || body.name.trim().length < 2) {
    details.push({ field: 'name', message: 'Name is required and must be at least 2 characters' });
  }
  if (typeof body.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim())) {
    details.push({ field: 'email', message: 'A valid email address is required' });
  }
  if (body.age !== undefined && body.age !== null && (typeof body.age !== 'number' || body.age < 16)) {
    details.push({ field: 'age', message: 'Age must be a number of at least 16' });
  }
  if (body.role !== undefined && !['user', 'admin'].includes(body.role)) {
    details.push({ field: 'role', message: 'Role must be either "user" or "admin"' });
  }
  return { details };
}

function validUserId(id) {
  return /^[a-f\d]{24}$/i.test(id) && mongoose.Types.ObjectId.isValid(id);
}

function handleUserError(res, error) {
  if (error.code === 11000) {
    return userError(res, 409, 'DUPLICATE_EMAIL', 'A user with this email already exists');
  }
  if (error.name === 'ValidationError') {
    const details = Object.values(error.errors).map(({ path, message }) => ({ field: path, message }));
    return userError(res, 400, 'VALIDATION_ERROR', 'Validation failed', details);
  }
  console.error('User API error:', error);
  return userError(res, 500, 'INTERNAL_SERVER_ERROR', 'An unexpected error occurred');
}

app.get('/api/users', async (_req, res) => {
  try {
    const users = await User.find().sort({ createdAt: -1 });
    res.json(users);
  } catch (error) {
    handleUserError(res, error);
  }
});

app.get('/api/users/:id', async (req, res) => {
  if (!validUserId(req.params.id)) {
    return userError(res, 400, 'INVALID_ID', 'Invalid MongoDB ID');
  }
  try {
    const user = await User.findById(req.params.id);
    if (!user) {
      return userError(res, 404, 'USER_NOT_FOUND', 'User not found');
    }
    return res.json(user);
  } catch (error) {
    return handleUserError(res, error);
  }
});

app.post('/api/users', async (req, res) => {
  const { details } = validateUser(req.body);
  if (details.length) {
    return userError(res, 400, 'VALIDATION_ERROR', 'Validation failed', details);
  }
  try {
    const user = await User.create({
      name: req.body.name.trim(),
      email: req.body.email.trim().toLowerCase(),
      age: req.body.age,
      role: req.body.role
    });
    return res.status(201).json(user);
  } catch (error) {
    return handleUserError(res, error);
  }
});

app.put('/api/users/:id', async (req, res) => {
  if (!validUserId(req.params.id)) {
    return userError(res, 400, 'INVALID_ID', 'Invalid MongoDB ID');
  }
  const { details } = validateUser(req.body);
  if (details.length) {
    return userError(res, 400, 'VALIDATION_ERROR', 'Validation failed', details);
  }
  try {
    const user = await User.findById(req.params.id);
    if (!user) {
      return userError(res, 404, 'USER_NOT_FOUND', 'User not found');
    }
    user.name = req.body.name.trim();
    user.email = req.body.email.trim().toLowerCase();
    user.age = req.body.age;
    user.role = req.body.role === undefined ? 'user' : req.body.role;
    await user.save();
    return res.json(user);
  } catch (error) {
    return handleUserError(res, error);
  }
});

app.delete('/api/users/:id', async (req, res) => {
  if (!validUserId(req.params.id)) {
    return userError(res, 400, 'INVALID_ID', 'Invalid MongoDB ID');
  }
  try {
    const user = await User.findByIdAndDelete(req.params.id);
    if (!user) {
      return userError(res, 404, 'USER_NOT_FOUND', 'User not found');
    }
    return res.status(204).end();
  } catch (error) {
    return handleUserError(res, error);
  }
});

app.get('/api/test-error', (_req, res) => {
  jlog('test_error_triggered', { level: 'warn', message: 'Test error endpoint called' });
  jlog('test_error_thrown', {
    error: 'This is a simulated server error for testing',
    error_type: 'server',
    level: 'error',
    message: 'Simulated server error occurred'
  });
  res.status(500).json({ message: 'Internal Server Error - This is a test error' });
});

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }
  if (req.originalUrl.startsWith('/api/users')) {
    if (error.type === 'entity.parse.failed') {
      return userError(res, 400, 'INVALID_JSON', 'Request body must contain valid JSON');
    }
    return handleUserError(res, error);
  }
  console.error('Unhandled server error:', error);
  return res.status(500).json({ message: 'Server error' });
});

const PORT = Number(process.env.BACKEND_PORT || 3000);
const MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:27017/testdb';

mongoose.connect(MONGO_URI)
  .then(() => {
    console.log('MongoDB Connected...');
    jlog('mongodb_connected', {
      uri: MONGO_URI.replace(/\/\/.*@/, '//*****@'),
      message: 'Successfully connected to MongoDB',
      level: 'info'
    });
    app.listen(PORT, () => {
      console.log(`Backend server running on port ${PORT}`);
      jlog('server_started', {
        port: PORT,
        level: 'info',
        message: `Server started on port ${PORT}`
      });
    });
  })
  .catch((error) => {
    console.error('MongoDB Connection Error:', error.message);
    process.exitCode = 1;
  });
