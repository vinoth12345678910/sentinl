/**
 * Build output verification tests.
 * Runs against the static export in out/ after `npm run build`.
 * Usage: node test/verify-build.js
 */
var fs = require('fs')
var path = require('path')
var execSync = require('child_process').execSync

var OUT = path.join(__dirname, '..', 'out')
var PASS = 0
var FAIL = 0

function assert(condition, msg) {
  if (condition) { PASS++; console.log('  PASS: ' + msg) }
  else { FAIL++; console.error('  FAIL: ' + msg) }
}

function grepFile(filePath, pattern) {
  var content = fs.readFileSync(filePath, 'utf-8')
  return content.indexOf(pattern) !== -1
}

// Run the QA smoke test for non-root container support in deploy scripts
try {
  var qaResult = execSync('bash "' + path.join(__dirname, '..', '..', 'test', 'qa-smoke.sh') + '"', { stdio: 'pipe', encoding: 'utf-8', timeout: 15000 })
  console.log(qaResult.stdout)
  assert(true, 'QA smoke test passed')
} catch (qaErr) {
  var output = qaErr.stdout || ''
  console.log(output)
  assert(false, 'QA smoke test failed: ' + (qaErr.stderr || qaErr.message))
}

function read(file) {
  return fs.readFileSync(path.join(OUT, file), 'utf-8')
}

function exists(file) {
  return fs.existsSync(path.join(OUT, file))
}

console.log('\n=== Build Output Verification ===\n')

// 1. Verify output directory exists
assert(exists('index.html'), 'out/index.html exists')
assert(exists('login.html'), 'out/login.html exists')
assert(exists('dashboard.html'), 'out/dashboard.html exists')
// Pages opened from alerts and links: src/app.js serves each of these exact files.
assert(exists('rollback/[token].html'), 'out/rollback/[token].html exists (one-click rollback page)')
assert(exists('status/[repoName].html'), 'out/status/[repoName].html exists (public status page)')
assert(exists('dashboard/apps/[name]/autopsy.html'), 'out/dashboard/apps/[name]/autopsy.html exists (crash autopsy page)')
assert(exists('admin/members.html'), 'out/admin/members.html exists (members, roles and invites)')
assert(exists('admin/trail.html'), 'out/admin/trail.html exists (activity trail)')
assert(exists('admin/keys.html'), 'out/admin/keys.html exists (key manager)')
assert(exists('admin/nodelogs.html'), 'out/admin/nodelogs.html exists (node logs)')
assert(exists('admin/audit-scan.html'), 'out/admin/audit-scan.html exists (security audit)')
assert(exists('invite/[token].html'), 'out/invite/[token].html exists (invite sign-up page)')
assert(exists('tailwind.css'), 'out/tailwind.css exists')
assert(exists('styles/globals.css'), 'out/styles/globals.css exists')

// 2. Landing page — no dashboard CSS bleed
var landing = read('index.html')
assert(!landing.includes('sidebar'), 'Landing page: no "sidebar" class name')
assert(!landing.includes('app-layout'), 'Landing page: no "app-layout" class name')
assert(!landing.includes('sidebar-nav'), 'Landing page: no "sidebar-nav" class name')
assert(!landing.includes('main-content'), 'Landing page: no "main-content" class name')
assert(!landing.includes('nav-item'), 'Landing page: no "nav-item" class name')

// 3. Landing page — page metadata correct
assert(landing.includes('"page":"/"'), 'Landing page: __NEXT_DATA__ page is "/"')
assert(landing.includes('"assetPrefix":"/sentinel"'), 'Landing page: assetPrefix is /sentinel')
assert(landing.includes('"nextExport":true'), 'Landing page: nextExport is true')

// 4. Landing page — tailwind.css is the only CSS link (no globals.css)
// The redesigned landing page also loads web fonts from Google Fonts, so count only the app's own CSS.
var cssLinks = (landing.match(/<link[^>]*rel="stylesheet"[^>]*>/g) || []).filter(function(l) { return !l.includes('fonts.googleapis.com') })
assert(cssLinks.length === 1, 'Landing page: exactly 1 app CSS link')
assert(cssLinks[0].includes('/sentinel/tailwind.css'), 'Landing page: CSS link points to /sentinel/tailwind.css')

// 5. Import page (GitHub repo picker — dynamic content renders client-side)
var importPage = read('dashboard/import.html')
assert(importPage.includes('Import from GitHub'), 'Import page: title is "Import from GitHub"')
assert(importPage.includes('sidebar'), 'Import page: has dashboard sidebar')

// Find and check the import JS chunk for API references
var CHUNKS = path.join(OUT, '_next/static/chunks/pages/dashboard')
var importChunkFile = fs.readdirSync(CHUNKS).filter(function(f) { return f.startsWith('import-') && f.endsWith('.js') })[0]
var importChunkContent = importChunkFile ? fs.readFileSync(path.join(CHUNKS, importChunkFile), 'utf-8') : ''
assert(importChunkContent.includes('getGithubRepos'), 'Import JS bundle: references getGithubRepos API call')
assert(importChunkContent.includes('importGithubRepo'), 'Import JS bundle: references importGithubRepo API call')
assert(importChunkContent.includes('/dashboard/create'), 'Import JS bundle: has link to manual setup wizard')

// 6. Create page (manual setup — pre-rendered form fields)
var createPage = read('dashboard/create.html')
assert(createPage.includes('New app'), 'Create page: contains "New app" heading')
assert(createPage.includes('GitHub repository URL'), 'Create page: has GitHub repo URL field')
assert(createPage.includes('Manual setup'), 'Create page: has "Manual setup" label')

// 7. Login page
var login = read('login.html')
assert(login.includes('Sign in'), 'Login page: contains "Sign in"')
assert(login.includes('Create account'), 'Login page: contains "Create account"')
assert(login.includes('Your username'), 'Login page: has username field')
assert(login.includes('Your password'), 'Login page: has password field')
assert(login.includes('Back to home'), 'Login page: has "Back to home" link')

// 8. Login page — styled by tailwind.css (the redesigned login no longer uses the dashboard's globals.css)
var loginCss = login.match(/<link[^>]*rel="stylesheet"[^>]*>/g) || []
assert(loginCss.some(function(l) { return l.includes('/sentinel/tailwind.css') }), 'Login page: loads /sentinel/tailwind.css')
assert(!loginCss.some(function(l) { return l.includes('globals.css') }), 'Login page: no dashboard globals.css bleed')

// 9. Dashboard page
var dash = read('dashboard.html')
assert(dash.includes('sidebar'), 'Dashboard page: has sidebar')
assert(dash.includes('data-slot="sidebar-wrapper"'), 'Dashboard page: has sidebar-wrapper')
assert(dash.includes('Dashboard'), 'Dashboard page: contains "Dashboard" heading')

var dashCss = dash.match(/<link[^>]*rel="stylesheet"[^>]*>/g) || []
var hasDashCss = dashCss.some(function(l) { return l.includes('/sentinel/tailwind.css') || l.includes('/_next/static/css/') })
assert(hasDashCss, 'Dashboard page: loads stylesheet with /sentinel prefix')

// 10. Asset URLs — all prefixed with /sentinel
var allPages = landing + login + dash + importPage + createPage
var allSrc = allPages.match(/src="\/[^"]+/g) || []
var allSrcOk = allSrc.every(function(s) { return s.startsWith('src="/sentinel/') || s.startsWith('src="https://') })
assert(allSrcOk, 'All src attributes start with /sentinel/ (or are external)')

var allHref = allPages.match(/href="\/[^"]+/g) || []
var externalOk = [/^href="\/sentinel(\/|"|$)/, /^href="\/\/localhost/, /^href="https?:\/\//]
var allHrefOk = allHref.every(function(h) {
  return externalOk.some(function(re) { return re.test(h) })
})
assert(allHrefOk, 'All href attributes (non-external) start with /sentinel/')

// 11. Build manifest
assert(exists('_next/static'), 'Static assets directory exists')

// 12. No hardcoded localhost:3000 fallback in source (env-var-inlined values are fine)
// Check source JS for the pattern `|| 'http://localhost:3000'` which indicates a
// production-unsafe fallback. Inlined env var values (from .env.local) will appear
// as the plain string without the `||` prefix.
function walkDir(dir) {
  var results = []
  var list = fs.readdirSync(dir)
  list.forEach(function(file) {
    var full = path.join(dir, file)
    var stat = fs.statSync(full)
    if (stat.isDirectory()) results = results.concat(walkDir(full))
    else if (file.endsWith('.js')) results.push(full)
  })
  return results
}
var jsFiles = walkDir(OUT)
var leakFiles = jsFiles.filter(function(f) {
  var content = fs.readFileSync(f, 'utf-8')
  // Pattern: a JS string literal `http://localhost:3000` preceded by `||`
  // (env var inlining produces just the value without `||`)
  return /\|\|\s*['"]http:\/\/localhost:3000['"]/.test(content)
})
assert(leakFiles.length === 0, 'No hardcoded localhost:3000 fallback in JS bundles (files: ' + leakFiles.join(', ') + ')')

// 13. No next export command needed check
assert(!fs.existsSync(path.join(OUT, 'export-detail.json')), 'No export-detail.json (using output:export)')

// Summary
console.log('\n=== Results: ' + PASS + ' passed, ' + FAIL + ' failed ===\n')
process.exit(FAIL > 0 ? 1 : 0)
