/**
 * Trigger Domain - Interfaces
 *
 * Core contracts for the Trigger Layer.
 * These interfaces define the pipeline that all triggers must follow.
 */

import type { Trigger } from "../investigation/Trigger.js";
import type { InvestigationId, TriggerId } from "../investigation/types.js";

/**
 * Explicit result kinds for trigger dispatch.
 * Replaces ambiguous empty investigationId with clear semantics.
 */
export type TriggerDispatchResultKind =
  | "CREATED"                    // New investigation created
  | "EXISTING_IDEMPOTENT_RESULT" // Idempotent duplicate delivery returned existing investigation
  | "DUPLICATE_IN_PROGRESS"      // Another request is already processing this trigger
  | "REJECTED"                   // Trigger rejected (validation, authorization, etc.)
  | "FAILED";                    // Unexpected error

/**
 * Base result fields common to all outcomes.
 */
interface BaseTriggerDispatchResult {
  readonly kind: TriggerDispatchResultKind;
  readonly triggerId: TriggerId;
  readonly triggerSource: string;
  readonly triggerType: string;
}

/**
 * Result when a new investigation was created.
 */
export interface TriggerDispatchCreated extends BaseTriggerDispatchResult {
  readonly kind: "CREATED";
  readonly investigationId: InvestigationId;
  readonly status: string;
}

/**
 * Result when an existing investigation was reused (idempotent delivery).
 */
export interface TriggerDispatchExistingIdempotent extends BaseTriggerDispatchResult {
  readonly kind: "EXISTING_IDEMPOTENT_RESULT";
  readonly investigationId: InvestigationId;
  readonly status: string;
}

/**
 * Result when a duplicate trigger is already being processed (race condition).
 */
export interface TriggerDispatchDuplicateInProgress extends BaseTriggerDispatchResult {
  readonly kind: "DUPLICATE_IN_PROGRESS";
  readonly investigationId?: InvestigationId;
  readonly status?: string;
}

/**
 * Result when trigger was rejected (validation, auth, etc.).
 */
export interface TriggerDispatchRejected extends BaseTriggerDispatchResult {
  readonly kind: "REJECTED";
  readonly error: string;
  readonly investigationId?: never;
  readonly status?: never;
  /** Candidate investigations when user must choose (only for "multiple" rejection reason). */
  readonly candidates?: readonly CandidateInvestigation[];
}

/**
 * Result when an unexpected error occurred.
 */
export interface TriggerDispatchFailed extends BaseTriggerDispatchResult {
  readonly kind: "FAILED";
  readonly error: string;
  readonly investigationId?: never;
  readonly status?: never;
}

/**
 * Result of dispatching a trigger to create an investigation.
 * Discriminated union with explicit result kinds.
 */
export type TriggerDispatchResult =
  | TriggerDispatchCreated
  | TriggerDispatchExistingIdempotent
  | TriggerDispatchDuplicateInProgress
  | TriggerDispatchRejected
  | TriggerDispatchFailed;

/**
 * Type guard to check if result indicates a successfully acquired investigation.
 */
export function isSuccessfulDispatch(result: TriggerDispatchResult): result is TriggerDispatchCreated | TriggerDispatchExistingIdempotent {
  return result.kind === "CREATED" || result.kind === "EXISTING_IDEMPOTENT_RESULT";
}

/**
 * Type guard to check if result indicates an investigation ID is available.
 */
export function hasInvestigationId(result: TriggerDispatchResult): result is TriggerDispatchCreated | TriggerDispatchExistingIdempotent | TriggerDispatchDuplicateInProgress {
  return "investigationId" in result && result.investigationId !== undefined;
}

/**
 * A lightweight candidate investigation shown to the user when association
 * cannot be guessed (multiple matches). Contains no secrets.
 */
export interface CandidateInvestigation {
  readonly investigationId: InvestigationId;
  readonly title: string;
  readonly status: string;
  readonly createdAt: Date;
}

/**
 * Interface for adapters that convert external events into Triggers.
 * Each external system (Slack, GitHub, etc.) implements one or more adapters.
 */
export interface ITriggerAdapter {
  readonly source: string;
  readonly type: string;

  /**
   * Converts raw external event data into a normalized Trigger object.
   * Returns null if the event cannot be converted (e.g., missing required fields).
   */
  adapt(rawEvent: unknown): Trigger | null;
}

/**
 * Interface for the TriggerValidator.
 * Validates that a Trigger has all required fields and valid values.
 */
export interface ITriggerValidator {
  /**
   * Validates a trigger object. Returns true if valid, throws if invalid.
   */
  validate(trigger: unknown): trigger is Trigger;
}

/**
 * Interface for the TriggerFactory.
 * Creates Trigger objects from validated adapter outputs.
 */
export interface ITriggerFactory {
  /**
   * Creates a Trigger from raw external event data.
   * Uses the appropriate adapter based on the event type.
   */
  create(adapter: ITriggerAdapter, rawEvent: unknown): Trigger;
}

/**
 * Interface for the TriggerDispatcher.
 * Receives validated Triggers and dispatches them to InvestigationService.
 */
export interface ITriggerDispatcher {
  /**
   * Dispatches a trigger to create an investigation.
   * Returns the dispatch result with explicit result kind and investigation ID.
   */
  dispatch(trigger: Trigger, options?: { associate?: boolean }): Promise<TriggerDispatchResult>;
}

/**
 * Interface for the TriggerRegistry.
 * Manages registration and lookup of trigger adapters.
 */
export interface ITriggerRegistry {
  /**
   * Registers a trigger adapter for a specific source and type.
   */
  register(adapter: ITriggerAdapter): void;

  /**
   * Finds an adapter that can handle the given source and type.
   */
  findAdapter(source: string, type: string): ITriggerAdapter | undefined;

  /**
   * Returns all registered adapters.
   */
  getAdapters(): ITriggerAdapter[];
}
