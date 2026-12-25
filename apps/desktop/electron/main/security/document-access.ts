import type { ResourceRef, TaskGrant } from '@sparkii/approval';
import type { ActionNormalizer } from './action-normalizer.js';

export async function verifyDocumentReadTargets(
  paths: string[],
  grant: TaskGrant,
  normalizer: Pick<ActionNormalizer, 'authorizeTarget'>,
  opts: { approvedHighRisk: boolean; expectedResources?: ResourceRef[] },
): Promise<{ ok: true; paths: string[] } | { ok: false; code: 'TARGET_DENIED' | 'HIGH_RISK_UNAPPROVED' | 'SCOPE_DENIED' | 'TRUST_ANCHOR' | 'TARGET_CHANGED'; message: string }> {
  if (opts.expectedResources && opts.expectedResources.length !== paths.length) {
    return { ok: false, code: 'TARGET_CHANGED', message: 'document.read target list changed after normalization' };
  }
  const canonical: string[] = [];
  for (let index = 0; index < paths.length; index += 1) {
    const path = paths[index]!;
    const resource = await normalizer.authorizeTarget(path, grant);
    const expected = opts.expectedResources?.[index];
    if (expected && (
      resource.value !== expected.value
      || resource.identity !== expected.identity
      || resource.parentIdentity !== expected.parentIdentity
    )) {
      return { ok: false, code: 'TARGET_CHANGED', message: `document.read target identity or parent changed: ${resource.value}` };
    }
    if (resource.scope === 'critical' || resource.hardDenyReason !== undefined || resource.trustAnchor === true) {
      return { ok: false, code: 'TRUST_ANCHOR', message: `document.read is denied for a protected target: ${resource.value}` };
    }
    const highRisk = resource.highRiskReason !== undefined || resource.scope === 'high-risk';
    if (highRisk && !opts.approvedHighRisk) {
      return { ok: false, code: 'HIGH_RISK_UNAPPROVED', message: `document.read requires high-risk approval: ${resource.value}` };
    }
    if (!highRisk && !['workspace', 'input', 'scratch', 'trusted', 'external'].includes(resource.scope)) {
      return { ok: false, code: 'SCOPE_DENIED', message: `document.read target is outside the allowed scope: ${resource.value}` };
    }
    canonical.push(resource.value);
  }
  return { ok: true, paths: canonical };
}

