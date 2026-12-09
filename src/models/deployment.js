const validStates = [
  'PENDING',
  'AWAITING_APPROVAL', // a production deploy requested by someone who may not deploy production
  'REJECTED',          // an owner declined that request
  'STARTED',
  'CLONED',
  'BUILT',
  'DEPLOYED',
  'VERIFYING',
  'HEALTHY',
  'SSL_PROVISIONING',
  'SUCCESS',
  'CANARY',
  'FAILED',
  'FAILED_AT_SPAWN',
  'FAILED_AT_CLONE',
  'FAILED_AT_PREFLIGHT',
  'FAILED_AT_BUILD',
  'FAILED_AT_DEPLOY',
  'FAILED_AT_VERIFY',
  'FAILED_AT_CANARY',
  'ROLLBACK_STARTED',
  'ROLLING_BACK',
  'ROLLED_BACK',
];

function createDeployment({ repo_name, branch, commit_hash, pusher, timestamp }) {
  const deployment_id = `deploy-${repo_name}-${timestamp}`;
  return {
    deployment_id,
    repo_name,
    branch,
    commit_hash,
    pusher,
    state: 'PENDING',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    failure_reason: null,
  };
}

function isValidState(state) {
  return validStates.includes(state);
}

module.exports = { createDeployment, isValidState, validStates };
