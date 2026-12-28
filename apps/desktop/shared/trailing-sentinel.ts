/**
 * Canonical implementation lives in `@sparkii/ui/trailing-sentinel` so renderer timeline
 * and main/agent code share one conservative, source-aware [DONE] cleanup.
 */
export {
  PLATFORM_GATEWAY_PROVIDER_ID,
  doneSentinelSourceForProvider,
  stripDoneSentinelsForProvider,
  stripTrailingDoneSentinels,
  type DoneSentinelSource,
} from '@sparkii/ui/trailing-sentinel';
