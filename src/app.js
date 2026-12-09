const express = require('express');
const path = require('path');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const timeoutMiddleware = require('./middleware/timeout');
const hostValidation = require('./middleware/hostValidation');
const webhookRoutes = require('./routes/webhook');
const authRoutes = require('./routes/auth');
const githubRoutes = require('./routes/github');
const deploymentRoutes = require('./routes/deployments');
const healthRoutes = require('./routes/health');
const appRoutes = require('./routes/apps');
const projectRoutes = require('./routes/projects');
const { router: envRoutes } = require('./routes/env');
const streamRoutes = require('./routes/deploymentStream');
const domainRoutes = require('./routes/domains');
const monitoringRoutes = require('./routes/monitoring');
const teamRoutes = require('./routes/teams');
const auditLogRoutes = require('./routes/auditLog');
const userRoutes = require('./routes/users');
const apiDocsRoutes = require('./routes/apiDocs');
const versionRoutes = require('./routes/versions');
const quarantineRoutes = require('./routes/quarantine');
const chaosRoutes = require('./routes/chaos');
const flightRecorderRoutes = require('./routes/flightRecorder');
const alertRoutes = require('./routes/alerts');
const memberRoutes = require('./routes/members');
const canaryRoutes = require('./routes/canary');
const enforcePolicy = require('./middleware/enforcePolicy');

const app = express();
const trustProxyRaw = process.env.TRUST_PROXY;
app.set('trust proxy', trustProxyRaw ? (/^\d+$/.test(trustProxyRaw) ? Number(trustProxyRaw) : trustProxyRaw) : 'loopback');

app.use(cors({
  origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',') : ['http://localhost:3001', 'http://localhost:3000'],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
}));
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(cookieParser());
app.use(hostValidation);
app.use(timeoutMiddleware);

// Activity trail: the caller's IP for every audit row, and a record of every change and refused request.
app.use(require('./services/trailService').middleware);

app.use('/', webhookRoutes);

app.use(express.json({ limit: '1mb' }));

// The dashboard lives under the /sentinel base path. Behind nginx the prefix is already removed before it gets here;
// without nginx (Docker, the Cloudflare tunnel, development) we remove it ourselves. Harmless when it is not there,
// so this no longer depends on NODE_ENV (which also decides how safe cookies are).
app.use((req, res, next) => {
  if (req.url === '/sentinel' || req.url.startsWith('/sentinel/') || req.url.startsWith('/sentinel?')) {
    req.url = req.url.slice('/sentinel'.length) || '/';
  }
  next();
});

// Access policy (services/policy.js): who may call what. Deny by default.
app.use(enforcePolicy);

app.use('/', healthRoutes);
app.use('/', authRoutes);
app.use('/', memberRoutes);
app.use('/', canaryRoutes);
app.use('/', githubRoutes);
app.use('/', deploymentRoutes);
app.use('/', appRoutes);
app.use('/', versionRoutes);
app.use('/', quarantineRoutes);
app.use('/', chaosRoutes);
app.use('/', flightRecorderRoutes);
app.use('/', alertRoutes);
app.use('/', projectRoutes);
app.use('/', envRoutes);
app.use('/', streamRoutes);
app.use('/', domainRoutes);
app.use('/', monitoringRoutes);
app.use('/', teamRoutes);
app.use('/', auditLogRoutes);
app.use('/', require('./routes/trail'));
app.use('/', require('./routes/keys'));
app.use('/', require('./routes/tunnel'));
app.use('/', require('./routes/team'));
app.use('/', require('./routes/settings'));
app.use('/', require('./routes/central'));
app.use('/', require('./routes/nodeLogs'));
app.use('/', require('./routes/auditScan'));
app.use('/', require('./routes/overview'));
app.use('/', userRoutes);
app.use('/', apiDocsRoutes);

const frontendOut = path.join(__dirname, '..', 'frontend', 'out');

// Serve Next.js static assets
app.use('/_next', express.static(path.join(frontendOut, '_next')));
app.use('/styles', express.static(path.join(frontendOut, 'styles')));
// No icon is shipped. Answering "no content" keeps browsers from logging a 404 error on their first visit.
app.get('/favicon.ico', (req, res) => res.status(204).end());
app.get('/tailwind.css',(req, res) => res.sendFile(path.join(frontendOut, 'tailwind.css')));

// Dashboard pages
app.get('/dashboard', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard.html')));
app.get('/dashboard/activity', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/activity.html')));
app.get('/dashboard/projects', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/projects.html')));
app.get('/dashboard/projects/:id', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/projects/[id].html')));
app.get('/dashboard/apps', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/apps.html')));
app.get('/dashboard/apps/:name', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/apps/[name].html')));
app.get('/dashboard/apps/:name/deployments/:id', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/apps/[name]/deployments/[id].html')));
app.get('/dashboard/create', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/create.html')));
app.get('/dashboard/import', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/import.html')));
app.get('/dashboard/settings', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/settings.html')));
app.get('/dashboard/teams', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/teams.html')));
app.get('/dashboard/monitoring', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/monitoring.html')));

app.get('/dashboard/apps/:name/autopsy', (req, res) => res.sendFile(path.join(frontendOut, 'dashboard/apps/[name]/autopsy.html')));

// Public pages opened from alerts and links (no login needed: the data routes decide what is shown)
app.get('/rollback/:token', (req, res) => res.sendFile(path.join(frontendOut, 'rollback/[token].html')));
// Same URL as the JSON API in routes/alerts.js: that route hands browsers (Accept: text/html) over to this page.
app.get('/status/:repoName', (req, res) => res.sendFile(path.join(frontendOut, 'status/[repoName].html')));

// Admin pages
app.get('/admin',(req, res) => res.sendFile(path.join(frontendOut, 'admin.html')));
app.get('/admin/users', (req, res) => res.sendFile(path.join(frontendOut, 'admin/users.html')));
app.get('/admin/members', (req, res) => res.sendFile(path.join(frontendOut, 'admin/members.html')));
// Sign-up page for an invite link (public: the link is the credential)
app.get('/invite/:token', (req, res) => res.sendFile(path.join(frontendOut, 'invite/[token].html')));
app.get('/admin/security', (req, res) => res.sendFile(path.join(frontendOut, 'admin/security.html')));
app.get('/admin/audit', (req, res) => res.sendFile(path.join(frontendOut, 'admin/audit.html')));
app.get('/admin/trail', (req, res) => res.sendFile(path.join(frontendOut, 'admin/trail.html')));
app.get('/admin/keys', (req, res) => res.sendFile(path.join(frontendOut, 'admin/keys.html')));
app.get('/admin/central', (req, res) => res.sendFile(path.join(frontendOut, 'admin/central.html')));
app.get('/admin/domain',(req, res) => res.sendFile(path.join(frontendOut, 'admin/domain.html')));
app.get('/admin/nodelogs', (req, res) => res.sendFile(path.join(frontendOut, 'admin/nodelogs.html')));
app.get('/admin/audit-scan', (req, res) => res.sendFile(path.join(frontendOut, 'admin/audit-scan.html')));

// Auth pages
app.get('/login', (req, res) => res.sendFile(path.join(frontendOut, 'login.html')));

// Landing page
app.get('/', (req, res) => res.sendFile(path.join(frontendOut, 'index.html')));

app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ message: 'Request body too large' });
  }
  // A body the caller sent badly (not JSON, wrong encoding) is the caller's mistake: 400, not a server error.
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ message: 'The request body is not valid JSON' });
  }
  if (typeof err.type === 'string' && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ message: 'The request body could not be read' });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ message: 'Internal server error' });
});

module.exports = app;
