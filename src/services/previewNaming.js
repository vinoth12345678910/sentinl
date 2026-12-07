// One definition of "production branch", "preview slug" and "preview container name".
//
// scripts/pipeline.sh computes the same slug in shell; test/unit/preview_isolation.test.js checks both agree.
// A preview deploy must never share a container name, state file or image pointer with production: that is what
// keeps a push to a feature branch from replacing the live app.

const MAX_SLUG = 40;
const PRODUCTION_BRANCHES = ['main', 'master'];

function isProductionBranch(branch) {
  return PRODUCTION_BRANCHES.includes(String(branch || 'main'));
}

/** "Feature/Login_Page" -> "feature-login-page". Same rules as the shell version in pipeline.sh. */
function slugify(branch) {
  const s = String(branch || '')
    .replace(/[^a-zA-Z0-9-]/g, '-')
    .replace(/--+/g, '-')
    .replace(/^-/, '')
    .replace(/-$/, '')
    .toLowerCase()
    .slice(0, MAX_SLUG)
    .replace(/-$/, '');
  return s || 'branch';
}

/** Docker container that runs a preview. Never the same as the production container (named after the app). */
function previewContainerName(repoName, branch) {
  return `${repoName}-pv-${slugify(branch)}`;
}

module.exports = { isProductionBranch, slugify, previewContainerName, MAX_SLUG, PRODUCTION_BRANCHES };
