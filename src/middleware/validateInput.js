const SAFE_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_REPO_NAME_LENGTH = 100;

function validateRepoName(repoName) {
  if (!repoName || typeof repoName !== 'string' || !SAFE_PATTERN.test(repoName) || repoName.length > MAX_REPO_NAME_LENGTH) {
    return false;
  }
  return true;
}

function validateDeploymentId(deploymentId) {
  if (!deploymentId || typeof deploymentId !== 'string' || !SAFE_PATTERN.test(deploymentId) || deploymentId.length > 200) {
    return false;
  }
  return true;
}

const NAME_MAX = 100;
const DESCRIPTION_MAX = 500;

// A person-chosen name (team, project): text, trimmed, 1 to NAME_MAX characters. Returns { ok: true, value } or
// { ok: false, message }. A number or an object is refused, never converted: it used to be stored as "12345.0".
function cleanName(value, label = 'Name') {
  if (value === undefined || value === null) return { ok: false, message: `${label} is required` };
  if (typeof value !== 'string') return { ok: false, message: `${label} must be text` };
  const v = value.trim();
  if (!v) return { ok: false, message: `${label} is required` };
  if (v.length > NAME_MAX) return { ok: false, message: `${label} must be ${NAME_MAX} characters or fewer` };
  return { ok: true, value: v };
}

// An optional description: absent, null or blank means "none" (value null); otherwise text of up to DESCRIPTION_MAX.
function cleanDescription(value, label = 'Description') {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, message: `${label} must be text` };
  const v = value.trim();
  if (v.length > DESCRIPTION_MAX) return { ok: false, message: `${label} must be ${DESCRIPTION_MAX} characters or fewer` };
  return { ok: true, value: v || null };
}

module.exports = { validateRepoName, validateDeploymentId, cleanName, cleanDescription, NAME_MAX, DESCRIPTION_MAX };
