/-
The `unimplemented` and `undeclared` checks of an `openapi` policy rule (ADR-297
decision 5, docs/contracts/formal-proofs.md section 7).

TypeScript reads each checkout's spec, resolves the service the rule covers, and does the
matching of decision 2 (docs/contracts/divergence-query.md section 5k) with the function
`get_divergences` uses. It writes each side of a rule as interned data: the rule's
operations, the service's routes that are judged (EXTRACTED, or OBSERVED now), and the
pairs its matching found. Every entry carries a key, the violation it would raise
(`<service>:<METHOD> <normalised template>`), interned over base and head together, so
two entries with one key raise one violation, as `policy.ts` counts them.

`unimplemented` and `undeclared` say plainly which keys diverge on a side. `check` decides
"every divergence in head was one in base" with masks, and `check_sound` proves it implies
the plain statement.
-/
import NeatProofs.Graph

namespace NeatProofs.OpenApi
open NeatProofs.Graph (mem)

/-- An operation of the rule's spec, or a route of its service: its entry number and its violation key. -/
structure Entry where
  id : Nat
  key : Nat
  deriving DecidableEq, Repr

/-- One side of one rule, base or head. -/
structure Side where
  /-- The rule's own operations. Empty when the rule doesn't check `unimplemented`. -/
  ops : List Entry
  /-- The service's judged routes. Empty when the rule doesn't check `undeclared`. -/
  routes : List Entry
  /-- `(operation entry, route entry)` for each match TypeScript found, over every spec covering the service. -/
  pairs : List (Nat × Nat)

/-! ### What a divergence is -/

/-- Some operation with key `k` matches no route. -/
def unimplemented (s : Side) (k : Nat) : Bool :=
  s.ops.any fun o => o.key == k && !s.pairs.any fun p => p.1 == o.id

/-- Some judged route with key `k` matches no operation. -/
def undeclared (s : Side) (k : Nat) : Bool :=
  s.routes.any fun r => r.key == k && !s.pairs.any fun p => p.2 == r.id

/-! ### Deciding it fast -/

/-- The keys of the entries `c` accepts, as one mask. -/
def mark {α : Type} (c : α → Bool) (key : α → Nat) (l : List α) : Nat :=
  l.foldl (fun m a => bif c a then m ||| (1 <<< key a) else m) 0

/-- The operation entries some route matches. -/
def matchedOps (s : Side) : Nat := mark (fun _ => true) Prod.fst s.pairs

/-- The route entries some operation matches. -/
def matchedRoutes (s : Side) : Nat := mark (fun _ => true) Prod.snd s.pairs

-- Each mask is bound once with `let`, so compiled code (the `#eval` NEAT reads witnesses
-- from) builds it once; the kernel shares it through its cache either way.

def unimplementedMask (s : Side) : Nat :=
  let m := matchedOps s
  mark (fun o => !mem m o.id) Entry.key s.ops

def undeclaredMask (s : Side) : Nat :=
  let m := matchedRoutes s
  mark (fun r => !mem m r.id) Entry.key s.routes

/-- No divergence in head that base didn't have. -/
def check (base head : Side) : Bool :=
  let mo := matchedOps head
  let ub := unimplementedMask base
  let mr := matchedRoutes head
  let db := undeclaredMask base
  (head.ops.all fun o => mem mo o.id || mem ub o.key) &&
  (head.routes.all fun r => mem mr r.id || mem db r.key)

/-- Every rule, as `(base, head)`. -/
def checkAll (rules : List (Side × Side)) : Bool :=
  rules.all fun r => check r.1 r.2

/-! ### The fast decision is the plain one -/

theorem testBit_or_shift (m s n : Nat) :
    (m ||| (1 <<< s)).testBit n = (m.testBit n || s == n) := by
  rw [Nat.testBit_or, Nat.one_shiftLeft, Nat.testBit_two_pow]
  cases h : s == n
  · have : s ≠ n := by simpa using h
    simp [this]
  · have : s = n := by simpa using h
    simp [this]

theorem mem_foldl_mark {α : Type} (c : α → Bool) (key : α → Nat) (k : Nat) :
    ∀ (l : List α) (m : Nat),
      mem (l.foldl (fun m a => bif c a then m ||| (1 <<< key a) else m) m) k =
        (mem m k || l.any fun a => c a && key a == k)
  | [], m => by simp
  | a :: l, m => by
    rw [List.foldl_cons, mem_foldl_mark c key k l, List.any_cons]
    cases hc : c a
    · simp
    · simp only [Bool.cond_true, mem, testBit_or_shift, Bool.true_and]
      cases m.testBit k <;> cases key a == k <;> cases l.any fun a => c a && key a == k <;> rfl

theorem mem_mark {α : Type} (c : α → Bool) (key : α → Nat) (l : List α) (k : Nat) :
    mem (mark c key l) k = l.any fun a => c a && key a == k := by
  unfold mark
  rw [mem_foldl_mark]
  simp [mem]

theorem mem_matchedOps (s : Side) (e : Nat) : mem (matchedOps s) e = s.pairs.any fun p => p.1 == e := by
  simp [matchedOps, mem_mark]

theorem mem_matchedRoutes (s : Side) (e : Nat) : mem (matchedRoutes s) e = s.pairs.any fun p => p.2 == e := by
  simp [matchedRoutes, mem_mark]

theorem mem_unimplementedMask (s : Side) (k : Nat) : mem (unimplementedMask s) k = unimplemented s k := by
  unfold unimplementedMask unimplemented
  rw [mem_mark]
  congr 1
  funext o
  rw [mem_matchedOps]
  cases o.key == k <;> cases s.pairs.any (fun p => p.1 == o.id) <;> rfl

theorem mem_undeclaredMask (s : Side) (k : Nat) : mem (undeclaredMask s) k = undeclared s k := by
  unfold undeclaredMask undeclared
  rw [mem_mark]
  congr 1
  funext r
  rw [mem_matchedRoutes]
  cases r.key == k <;> cases s.pairs.any (fun p => p.2 == r.id) <;> rfl

/-- A passing check means every `unimplemented` and `undeclared` key in head was one in base. -/
theorem check_sound (base head : Side) (h : check base head = true) :
    (∀ k, unimplemented head k = true → unimplemented base k = true) ∧
      (∀ k, undeclared head k = true → undeclared base k = true) := by
  simp only [check, Bool.and_eq_true, List.all_eq_true, Bool.or_eq_true] at h
  obtain ⟨hops, hroutes⟩ := h
  refine ⟨fun k hk => ?_, fun k hk => ?_⟩
  · simp only [unimplemented, List.any_eq_true, Bool.and_eq_true, beq_iff_eq, Bool.not_eq_true'] at hk
    obtain ⟨o, ho, hkey, hnone⟩ := hk
    rcases hops o ho with hm | hb
    · rw [mem_matchedOps, hnone] at hm; contradiction
    · rw [mem_unimplementedMask, hkey] at hb; exact hb
  · simp only [undeclared, List.any_eq_true, Bool.and_eq_true, beq_iff_eq, Bool.not_eq_true'] at hk
    obtain ⟨r, hr, hkey, hnone⟩ := hk
    rcases hroutes r hr with hm | hb
    · rw [mem_matchedRoutes, hnone] at hm; contradiction
    · rw [mem_undeclaredMask, hkey] at hb; exact hb

/-- `checkAll` passing means every rule's check passed, so `check_sound` holds for each. -/
theorem checkAll_sound (rules : List (Side × Side)) (h : checkAll rules = true) :
    ∀ r ∈ rules, (∀ k, unimplemented r.2 k = true → unimplemented r.1 k = true) ∧
      (∀ k, undeclared r.2 k = true → undeclared r.1 k = true) := by
  intro r hr
  simp only [checkAll, List.all_eq_true] at h
  exact check_sound r.1 r.2 (h r hr)

/-! ### Witnesses -/

/-- A new `unimplemented` key, read off the masks: the kernel confirms it at mask speed. -/
theorem new_unimplemented {base head : Side} {k : Nat}
    (h : (mem (unimplementedMask head) k && !mem (unimplementedMask base) k) = true) :
    (unimplemented head k && !unimplemented base k) = true := by
  rwa [mem_unimplementedMask, mem_unimplementedMask] at h

/-- A new `undeclared` key, read off the masks. -/
theorem new_undeclared {base head : Side} {k : Nat}
    (h : (mem (undeclaredMask head) k && !mem (undeclaredMask base) k) = true) :
    (undeclared head k && !undeclared base k) = true := by
  rwa [mem_undeclaredMask, mem_undeclaredMask] at h

/-- One line per new divergence for NEAT to read back: `unimplemented <rule> <key>` or `undeclared <rule> <key>`. -/
def newDivergences (rules : List (Side × Side)) : List String :=
  rules.zipIdx.flatMap fun (r, i) =>
    let uh := unimplementedMask r.2
    let ub := unimplementedMask r.1
    let dh := undeclaredMask r.2
    let db := undeclaredMask r.1
    ((r.2.ops.map Entry.key).eraseDups.filter fun k => mem uh k && !mem ub k).map (s!"unimplemented {i} {·}") ++
    ((r.2.routes.map Entry.key).eraseDups.filter fun k => mem dh k && !mem db k).map (s!"undeclared {i} {·}")

end NeatProofs.OpenApi
