// Turns an activity-log action ("auth.login", "POST /apps/:repoName/crashes") into a short sentence.
// Used by the Activity page and the dashboard.

// Named actions, as the server records them, in plain words.
const NAMED = {
  'auth.login': 'Signed in', 'auth.register': 'Created an account', 'auth.logout': 'Signed out',
  'access.denied': 'Was refused access', 'trail.export': 'Exported the activity log',
  'invite.create': 'Created an invite link', 'invite.revoke': 'Revoked an invite link',
  'member.role_change': 'Changed a member\'s role', 'member.remove': 'Removed a member', 'user.update_role': 'Changed a member\'s role',
  'team.create': 'Created a team', 'team.update': 'Renamed a team', 'team.delete': 'Deleted a team',
  'team.add_member': 'Added someone to a team', 'team.remove_member': 'Removed someone from a team',
  'team.add_project': 'Gave a team a project', 'team.remove_project': 'Took a project from a team',
  'org.rename': 'Renamed the organization', 'app.access_set': 'Changed who can reach an app',
  'alerts.update': 'Changed alert settings', 'canary.strategy': 'Changed the deploy strategy',
  'app.deploy': 'Deployed', 'app.rollback': 'Rolled back', 'app.env.read': 'Read env variables', 'app.env.write': 'Changed an env variable',
  'key.rotate': 'Rotated the master key', 'members.invite': 'Invited a member',
}
// Requests recorded as "METHOD /path": the most common ones, matched on the path's ending.
const ROUTES = [
  [/^POST .*\/crashes$/, 'Checked the container for crashes'], [/^POST .*\/deploy$/, 'Started a deploy'],
  [/^POST .*\/rollback(-token)?$/, 'Rolled back'], [/^(PUT|POST) .*\/env(\/|$)/, 'Changed an env variable'], [/^DELETE .*\/env\//, 'Deleted an env variable'],
  [/^POST .*\/alerts\/test$/, 'Sent a test alert'], [/^PUT .*\/alerts$/, 'Changed alert settings'], [/^PUT .*\/strategy$/, 'Changed the deploy strategy'],
  [/^POST .*\/canary\/promote$/, 'Promoted a rollout'], [/^POST .*\/canary\/abort$/, 'Aborted a rollout'], [/\/tunnel/, 'Changed the public URL'],
  [/\/quarantine/, 'Quarantined an app'], [/\/chaos/, 'Ran a recovery drill'], [/^POST .*\/preflight$/, 'Ran a pre-flight scan'],
  [/^POST .*\/audit-scan$/, 'Ran the security audit'], [/\/keys\/rotate$/, 'Rotated the master key'], [/^POST \/apps$|\/import$/, 'Added an app'],
  [/^DELETE \/apps\/[^/]+$/, 'Deleted an app'], [/^POST .*\/domains/, 'Added a domain'],
  // Failed or unnamed attempts are recorded as the bare request.
  [/^POST \/auth\/login$/, 'Tried to sign in'], [/^POST \/auth\/register$/, 'Tried to create an account'],
  [/^POST \/auth\/logout$/, 'Signed out'], [/^POST \/auth\/refresh$/, 'Renewed a session'],
]
export const describe = (action) => NAMED[action] || (ROUTES.find(([re]) => re.test(action)) || [])[1] || null
