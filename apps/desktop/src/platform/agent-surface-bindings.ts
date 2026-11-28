// AUTO-GENERATED from agents/*/manifest.yaml - do not edit by hand.
import type { ComponentType } from 'react';

import Surface_bid_writing from '../../agents/bid-writing/surface/index.js';
import Surface_contract_review from '../../agents/contract-review/surface/index.js';
import Surface_general from '../../agents/general/surface/index.js';
import Surface_knowledge_qa from '../../agents/knowledge-qa/surface/index.js';
import Surface_procurement_review from '../../agents/procurement-review/surface/index.js';
import Surface_tender_radar from '../../agents/tender-radar/surface/index.js';
export const surfaceByAgent: Record<string, ComponentType<any>> = {
"bid-writing": Surface_bid_writing,
"contract-review": Surface_contract_review,
"general": Surface_general,
"knowledge-qa": Surface_knowledge_qa,
"procurement-review": Surface_procurement_review,
"tender-radar": Surface_tender_radar,
};
