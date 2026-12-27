/**
 * Which model a turn ran on, and whether it was a failover.
 *
 * `result.modelUsage` is cumulative over the CLI session — a resumed child
 * carries the transcript it resumed — so its "busiest" model can be one the
 * child never called this turn (e.g. after a `/model` switch, the old model
 * still has far more output tokens). The per-message `model` on main-agent
 * assistant replies is the only per-turn signal, so the footer uses that.
 */
import { parseModelFamily } from "../shared/models.js";

export interface TurnModelDecision {
  /** Model to print in the footer. */
  model: string;
  /** Set only when a main-agent reply this turn came from another model. */
  failoverFrom: string | null;
}

/**
 * Whether two ids are certain to name different models. The id on a reply is
 * often spelled differently from the one asked for (a region prefix, a date, a
 * context suffix, a proxy alias), so family and version are compared. An id
 * that cannot be read, or an alias without a version, proves nothing.
 */
function areDifferentModels(a: string, b: string): boolean {
  const [one, other] = [parseModelFamily(a), parseModelFamily(b)];
  if (!one || !other) return false;
  if (one.family !== other.family) return true;
  if (one.version[0] === 0 || other.version[0] === 0) return false;
  return one.version.join(".") !== other.version.join(".");
}

export function decideTurnModel(args: {
  activeModel: string | null;
  /** `message.model` of each main-agent (non-subagent) assistant reply this turn, in order. */
  turnModels: readonly string[];
  /** The models it was given up for another one during the turn (`/model set`). Their last replies can come after that. */
  earlierModels?: readonly string[];
  /** Fallback label when no main-agent reply was seen (e.g. busiest `modelUsage` entry). */
  usageModel: string | null;
}): TurnModelDecision {
  const { activeModel, turnModels, earlierModels = [], usageModel } = args;
  const fallback = activeModel ?? usageModel ?? "sdk";
  if (!activeModel || turnModels.length === 0) {
    return { model: fallback, failoverFrom: null };
  }
  const earlier = (reply: string) => earlierModels.find((m) => !areDifferentModels(m, reply));
  const others = turnModels.filter((m) => areDifferentModels(m, activeModel));
  const different = others.filter((m) => !earlier(m));
  if (different.length === 0) {
    // The new one has not said anything yet when all of them are the old one's.
    const before = others.length === turnModels.length ? earlier(others[others.length - 1]) : undefined;
    return { model: before ?? activeModel, failoverFrom: null };
  }
  return { model: different[different.length - 1], failoverFrom: activeModel };
}
