export function createAuditExporter(
  download: (filename: string, text: string) => void,
  now: () => Date = () => new Date(),
): (jsonl: string) => void {
  return (jsonl: string) => {
    download(`sparkii-audit-${now().toISOString().slice(0, 10)}.jsonl`, jsonl);
  };
}
