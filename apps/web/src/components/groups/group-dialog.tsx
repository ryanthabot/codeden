import type { ProjectGroup } from "@codeden/contracts";
import { Check, FolderPlus, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useClient } from "@/lib/api";
import { useSnapshotData } from "@/lib/queries";
import { cn } from "@/lib/utils";

/**
 * Create a project group or edit one (its name and members). A group is the owner's
 * organisation only: saving it changes nothing in the projects. Members already in the group
 * stay listed even when their project is archived, so a rename never drops one silently.
 */
export function GroupDialog({
  open,
  onOpenChange,
  group,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The group to edit; omitted creates a new one. */
  group?: ProjectGroup;
}) {
  const client = useClient();
  const projects = useSnapshotData((s) => s.projects, []);
  const [name, setName] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(group?.name ?? "");
    setMembers(group?.projectIds ?? []);
  }, [open, group]);

  const active = new Set(projects.map((p) => p.id));
  const gone = members.filter((id) => !active.has(id));
  const toggle = (id: string) =>
    setMembers((m) => (m.includes(id) ? m.filter((x) => x !== id) : [...m, id]));

  async function save() {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      if (group) await client.updateProjectGroup(group.id, { name: trimmed, projectIds: members });
      else await client.createProjectGroup({ name: trimmed, projectIds: members });
      onOpenChange(false);
    } catch (error) {
      toast.error("Couldn't save the group", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Users className="size-4" /> {group ? "Edit group" : "New group"}
          </DialogTitle>
          <DialogDescription>
            Keep related projects together. A group changes nothing about how they run.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Group name"
            aria-label="Group name"
            autoFocus
          />
          <div className="max-h-64 space-y-1 overflow-y-auto scroll-thin">
            {projects.length === 0 && (
              <p className="px-2 py-3 text-sm text-muted-foreground">No projects yet.</p>
            )}
            {projects.map((project) => {
              const picked = members.includes(project.id);
              return (
                <button
                  key={project.id}
                  type="button"
                  onClick={() => toggle(project.id)}
                  aria-pressed={picked}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent",
                    picked && "text-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center rounded border border-border",
                      picked && "border-primary bg-primary text-primary-foreground",
                    )}
                  >
                    {picked && <Check className="size-3" />}
                  </span>
                  <span className="truncate">{project.name}</span>
                </button>
              );
            })}
            {gone.map((id) => (
              <div
                key={id}
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground"
              >
                <span className="flex size-4 shrink-0 items-center justify-center rounded border border-dashed border-border" />
                <span className="flex-1 truncate">Archived project</span>
                <button
                  type="button"
                  onClick={() => setMembers((m) => m.filter((x) => x !== id))}
                  className="text-xs text-status-waiting hover:underline"
                >
                  Remove
                </button>
              </div>
            ))}
            {projects.length > 0 && gone.length === 0 && members.length === 0 && (
              <p className="flex items-center gap-1.5 px-2 pt-1 text-xs text-muted-foreground">
                <FolderPlus className="size-3" /> Pick the projects to keep together.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !name.trim()}>
              {group ? "Save group" : "Create group"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
