import { readDiskRevision } from "@/lib/session-disk-revision";
import { NO_STORE, readSessionIdsRequest } from "@/lib/session-ids-request";
import { knownSessionPath } from "@/lib/session-reader";
import { MAX_HOT_SESSIONS } from "@/lib/session-hot-contract";

export async function POST(req: Request): Promise<Response> {
  const ids = await readSessionIdsRequest(req, MAX_HOT_SESSIONS);
  if (ids instanceof Response) return ids;
  const revisions = await Promise.all([...new Set(ids)].map(async (id) => {
    const path = knownSessionPath(id);
    return [id, path ? await readDiskRevision(path) : null] as const;
  }));
  return Response.json({ revisions: Object.fromEntries(revisions) }, { headers: NO_STORE });
}
