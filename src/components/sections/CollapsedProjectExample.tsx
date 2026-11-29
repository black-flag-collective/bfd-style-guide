import { ChevronRight } from "lucide-react";

/** Shared collapsed project row in the cost examples. */
export function CollapsedProjectExample({ name, sessions, cost, compact = false }: Readonly<{
  name: string;
  sessions: number;
  cost: string;
  compact?: boolean;
}>) {
  const size = compact ? 16 : 18;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 14px 8px 34px" }}>
      <ChevronRight size={10} strokeWidth={2} style={{ color: "#A1A1AA" }} />
      <div style={{ width: 40, height: size, borderRadius: compact ? 3 : 4, background: "#18181B", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <img src="/logos/bfd-light.svg" alt="" style={{ width: 32, height: "auto" }} />
      </div>
      <span style={{ fontSize: 11, fontWeight: 600, color: "#18181B" }}>{name}</span>
      <span style={{ fontSize: 9, color: "#71717A" }}>{sessions} sessions</span>
      <span style={{ fontSize: 11, fontWeight: 600, fontFamily: "monospace", color: "#18181B", marginLeft: "auto" }}>{cost}</span>
    </div>
  );
}
