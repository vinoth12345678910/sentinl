// Production approval: a deploy of the production branch that nobody with the right to ship it has started yet.
//
//   requestProduction()  records a deployment in state AWAITING_APPROVAL (nothing is built or started)
//   approve()            an owner starts it: the normal pipeline runs with the owner's production variables
//   reject()             an owner declines: state REJECTED, with an optional reason
//
// Who may approve is decided by the access policy (permission app.deploy.production), not here.

const config = require('../config');
const deploymentService = require('./deploymentService');
const appConfigService = require('./appConfigService');
const pipelineService = require('./pipelineService');
const { allocatePort } = require('./portAllocator');
const logger = require('./loggerService');
const { createDeployment } = require('../models/deployment');

class ApprovalError extends Error {
  constructor(code, message) { super(message); this.name = 'ApprovalError'; this.code = code; } // NOT_FOUND | CONFLICT | NO_PORT
}

/** Record a production deploy that waits for an owner. Returns the deployment. */
function requestProduction({ repoName, branch, commitHash, requestedBy, repoUrl }) {
  const deployment = createDeployment({
    repo_name: repoName, branch, commit_hash: commitHash || 'HEAD', pusher: requestedBy || 'unknown', timestamp: Date.now().toString(),
  });
  deployment.state = 'AWAITING_APPROVAL';
  deployment.approval = {
    requested_by: requestedBy || 'unknown',
    requested_at: new Date().toISOString(),
    trigger: { repo_url: repoUrl || null, commit_hash: commitHash || 'HEAD', branch },
  };
  deploymentService.create(deployment);
  logger.log(repoName, 'INFO', deployment.deployment_id, `Production deploy of ${branch} requested by ${requestedBy || 'unknown'}: waiting for an owner`);
  return deployment;
}

function pending(deploymentId, repoName) {
  const dep = deploymentService.read(deploymentId);
  if (!dep || dep.repo_name !== repoName || !dep.approval) throw new ApprovalError('NOT_FOUND', 'Request not found');
  if (dep.state !== 'AWAITING_APPROVAL') throw new ApprovalError('CONFLICT', `This request was already decided (${dep.state})`);
  return dep;
}

/** Start an approved request. Resolves to the deployment. */
async function approve({ repoName, deploymentId, user }) {
  const dep = pending(deploymentId, repoName);
  const app = appConfigService.getAppConfig(repoName);
  if (!app) throw new ApprovalError('NOT_FOUND', 'App not found');
  const t = dep.approval.trigger || {};
  const repoUrl = t.repo_url || app.repo_url;
  if (!repoUrl) throw new ApprovalError('CONFLICT', 'The app has no repository URL');

  const approval = { ...dep.approval, decision: 'approved', decided_by: user && user.username ? user.username : 'admin', decided_at: new Date().toISOString() };
  const started = deploymentService.patch(deploymentId, { state: 'PENDING', approval });

  let hostPort = app.host_port;
  if (!hostPort || hostPort === config.PORT) {
    try { hostPort = await allocatePort(repoName); } catch {
      deploymentService.patch(deploymentId, { state: 'AWAITING_APPROVAL', approval: dep.approval });
      throw new ApprovalError('NO_PORT', 'No free port is available on this server');
    }
    appConfigService.updateAppConfig(repoName, { host_port: hostPort });
  }
  try { require('../routes/env').writeEnvFiles(repoName); } catch (e) { logger.log(repoName, 'WARN', deploymentId, `Failed to write env files: ${e.message}`); }

  logger.log(repoName, 'INFO', deploymentId, `Production deploy approved by ${approval.decided_by}`);
  pipelineService.trigger(repoName, deploymentId, repoUrl, t.commit_hash || 'HEAD', hostPort,
    app.container_port || 3000, app.health_path || '/health', t.branch || 'main', { envKind: 'production' });
  return started;
}

function reject({ repoName, deploymentId, user, reason }) {
  const dep = pending(deploymentId, repoName);
  const clean = String(reason || '').replace(/[\r\n]+/g, ' ').slice(0, 200);
  const approval = { ...dep.approval, decision: 'rejected', decided_by: user && user.username ? user.username : 'admin', decided_at: new Date().toISOString() };
  const rejected = deploymentService.patch(deploymentId, { state: 'REJECTED', failure_reason: clean || 'Declined by an owner', approval });
  logger.log(repoName, 'INFO', deploymentId, `Production deploy rejected by ${approval.decided_by}${clean ? `: ${clean}` : ''}`);
  return rejected;
}

/** Requests of one app, waiting ones first. */
function listRequests(repoName) {
  const all = deploymentService.listByApp(repoName).filter((d) => d.approval);
  return all.sort((a, b) => (a.state === 'AWAITING_APPROVAL' ? 0 : 1) - (b.state === 'AWAITING_APPROVAL' ? 0 : 1));
}

module.exports = { ApprovalError, requestProduction, approve, reject, listRequests };
