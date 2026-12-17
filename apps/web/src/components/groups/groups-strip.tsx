import { Link } from "@tanstack/react-router";
import { Plus, Users } from "lucide-react";
import { useState } from "react";
import { useSnapshotData } from "@/lib/queries";
import { useViewport } from "@/lib/viewport";
import { useLayoutStore } from "@/stores/layout";
import { GroupDialog } from "./group-dialog";

/**
 * The control page's project groups: one chip per group, opening its page, and a way to make
 * a new one. A group keeps related projects together; it changes nothing about how they run.
 */
export function GroupsStrip() {
  const groups = useSnapshotData((s) => s.projectGroups, []);
  const [creating, setCreating] = useState(false);
  const focus = useLayoutStore((s) => s.focusMode);
  const { drawerNav } = useViewport();
  if (focus && !drawerNav) return null;
  return (
    <section
      aria-label="Project groups"
      className="flex shrink-0 flex-wrap items-center gap-1.5 border-b bg-muted/10 px-3 py-1.5"
    >
      <span className="mr-0.5 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
        Groups
      </span>
      {groups.map((group) => (
        <Link
          key={group.id}
          to="/groups/$groupId"
          params={{ groupId: group.id }}
          className="inline-flex h-6 items-center gap-1.5 rounded-full border border-border bg-card/60 px-2.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <Users className="size-3" />
          {group.name}
          <span className="tabular-nums text-muted-foreground/70">{group.projectIds.length}</span>
        </Link>
      ))}
      <button
        type="button"
        onClick={() => setCreating(true)}
        className="inline-flex h-6 items-center gap-1 rounded-full border border-dashed border-border px-2.5 text-xs text-muted-foreground hover:text-foreground"
      >
        <Plus className="size-3" /> New group
      </button>
      <GroupDialog open={creating} onOpenChange={setCreating} />
    </section>
  );
}
