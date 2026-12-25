/**
 * Per-bit desktop UI gating for `/v1/me` capabilities (design §1.3/§3.7/§10.2 #3/#51).
 *
 * - missing `capabilities` (legacy server 200) => state 'legacy' (all P1 paths disabled);
 * - object present => four independent booleans, never collapse individual false bits into legacy;
 * - network/parse failure / not yet probed => state 'capability_unknown': do NOT assume P1 is
 *   available and do NOT call it legacy; show "正在确认平台能力…" until a definitive snapshot arrives.
 */
export interface RadarCapabilitySnapshotLike {
  state?: string;
  legacy?: boolean;
  confirmed?: boolean;
  enabled?: {
    lifecycle?: boolean;
    delta?: boolean;
    annotations?: boolean;
    writeIdempotency?: boolean;
    newsPaging?: boolean;
    crm?: boolean;
  };
}

export interface RadarCapabilityGates {
  known: boolean;
  legacy: boolean;
  unknown: boolean;
  lifecycle: boolean;
  delta: boolean;
  annotations: boolean;
  writeIdempotency: boolean;
  newsPaging: boolean;
  crm: boolean;
  label?: string;
}

const NONE: RadarCapabilityGates = {
  known: false, legacy: false, unknown: true,
  lifecycle: false, delta: false, annotations: false, writeIdempotency: false,
  newsPaging: false, crm: false,
  label: '正在确认平台能力…',
};

export function radarCapabilityGates(snapshot: RadarCapabilitySnapshotLike | null | undefined): RadarCapabilityGates {
  if (!snapshot || typeof snapshot !== 'object') return { ...NONE };
  if (snapshot.state === 'legacy' || snapshot.legacy === true) {
    return {
      known: true, legacy: true, unknown: false,
      lifecycle: false, delta: false, annotations: false, writeIdempotency: false,
      newsPaging: false, crm: false,
    };
  }
  if (snapshot.state !== 'ready') {
    return { ...NONE };
  }
  const enabled = snapshot.enabled ?? {};
  return {
    known: true, legacy: false, unknown: false,
    lifecycle: enabled.lifecycle === true,
    delta: enabled.delta === true,
    annotations: enabled.annotations === true,
    writeIdempotency: enabled.writeIdempotency === true,
    newsPaging: enabled.newsPaging === true,
    crm: enabled.crm === true,
  };
}
