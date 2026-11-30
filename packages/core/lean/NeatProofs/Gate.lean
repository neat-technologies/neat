/-
The gate verdict, modelled (ADR-281, target 1).

A gate run produces conditions, each with a status. A condition is required or not;
a non-required one never decides it. The verdict passes only when every required condition is present and
passed; a required condition that failed, came back unknown, or never ran at all
makes the verdict fail. `packages/core/src/pr-verdict.ts` `buildGateVerdict` is the
shipped code; `test/formal-gate-conformance.test.ts` checks it against `verdict`
on every status combination it can produce.
-/
namespace NeatProofs.Gate

inductive Status where
  | pass
  | fail
  | unknown
  deriving DecidableEq, Repr

structure Condition where
  name : String
  status : Status
  deriving DecidableEq, Repr

/-- Every condition carrying this name passed, and at least one carries it. -/
def namePassed (cs : List Condition) (n : String) : Bool :=
  cs.any (fun c => c.name == n) && cs.all (fun c => c.name != n || c.status == .pass)

/-- The verdict: every required name is present and every condition under it passed. -/
def verdict (required : List String) (cs : List Condition) : Bool :=
  required.all (namePassed cs)

/-- A passing verdict means every required condition ran and passed. -/
theorem passed_implies_required_ran
    (required : List String) (cs : List Condition) (h : verdict required cs = true) :
    ∀ n ∈ required, ∃ c ∈ cs, c.name = n ∧ c.status = .pass := by
  intro n hn
  simp only [verdict, List.all_eq_true] at h
  have hp := h n hn
  simp only [namePassed, Bool.and_eq_true, List.any_eq_true, List.all_eq_true, beq_iff_eq,
    Bool.or_eq_true, bne_iff_ne, ne_eq] at hp
  obtain ⟨⟨c, hc, hname⟩, hall⟩ := hp
  refine ⟨c, hc, hname, ?_⟩
  rcases hall c hc with h1 | h1
  · exact absurd hname h1
  · exact h1

/-- A passing verdict means no condition under a required name failed or came back unknown. -/
theorem passed_implies_no_required_nonpass
    (required : List String) (cs : List Condition) (h : verdict required cs = true) :
    ∀ c ∈ cs, c.name ∈ required → c.status = .pass := by
  intro c hc hreq
  simp only [verdict, List.all_eq_true] at h
  have hp := h c.name hreq
  simp only [namePassed, Bool.and_eq_true, List.all_eq_true, Bool.or_eq_true, bne_iff_ne,
    ne_eq, beq_iff_eq] at hp
  rcases hp.2 c hc with h1 | h1
  · exact absurd rfl h1
  · exact h1

/-- The contrapositive the gate relies on: a required check that failed, came back
unknown, or never ran makes the verdict fail. -/
theorem failed_or_missing_blocks
    (required : List String) (cs : List Condition) (n : String) (hn : n ∈ required)
    (hbad : (∀ c ∈ cs, c.name ≠ n) ∨ (∃ c ∈ cs, c.name = n ∧ c.status ≠ .pass)) :
    verdict required cs = false := by
  cases hv : verdict required cs with
  | false => rfl
  | true =>
    exfalso
    rcases hbad with hmissing | ⟨c, hc, hname, hstatus⟩
    · obtain ⟨c, hc, hname, _⟩ := passed_implies_required_ran required cs hv n hn
      exact hmissing c hc hname
    · exact hstatus (passed_implies_no_required_nonpass required cs hv c hc (hname ▸ hn))

/-- Non-required conditions never make a verdict pass: dropping them can't turn a fail into a pass. -/
theorem verdict_ignores_nonrequired
    (required : List String) (cs : List Condition) (c : Condition) (hc : c.name ∉ required) :
    verdict required (c :: cs) = verdict required cs := by
  induction required with
  | nil => rfl
  | cons r rs ih =>
    have hr : c.name ≠ r := fun h => hc (h ▸ List.mem_cons_self ..)
    have hrs : c.name ∉ rs := fun h => hc (List.mem_cons_of_mem _ h)
    simp only [verdict, List.all_cons] at ih ⊢
    rw [ih hrs]
    congr 1
    have hb : (c.name == r) = false := beq_false_of_ne hr
    have hn : (c.name != r) = true := by simp [bne, hb]
    simp [namePassed, hb, hn]

end NeatProofs.Gate
