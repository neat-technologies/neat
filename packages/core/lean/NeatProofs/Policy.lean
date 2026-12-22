/-
A change creates no new policy violation (ADR-281, target 2).

The base graph and the head graph of a change are encoded over one numbering, with
node types, the FrontierNode set, the dependency-node set, the agent-session set and
each node field as bitmasks. The rules are the policy rule types whose meaning is a
property of the graph's shape: structural, provenance and ownership
(docs/contracts/formal-proofs.md, sections 3 and 7).
`spec*` says what a violation is, plainly, as `policy.ts` evaluates it. `check`
decides "every violation in head was already a violation in base" with masks, and
`check_sound` proves it implies the plain statement. Field-guard, blast-radius and
compatibility rules aren't encoded; the caller reports them as outside the proof.
-/
import NeatProofs.Graph

namespace NeatProofs.Policy
open NeatProofs.Graph (mem)

structure PEdge where
  src : Nat
  dst : Nat
  kind : Nat
  prov : Nat
  deriving DecidableEq, Repr

structure G where
  /-- `(nodeType, mask)`. -/
  types : List (Nat × Nat)
  frontier : Nat
  dep : Nat
  /-- Agent-session nodes (ADR-287). `policy.ts` leaves their edges out, so `spec*` does too. -/
  session : Nat
  /-- `(field, mask of nodes carrying it non-empty)`. -/
  fields : List (Nat × Nat)
  edges : List PEdge

def maskOf (l : List (Nat × Nat)) (k : Nat) : Nat :=
  match l.find? (fun p => p.1 == k) with
  | some p => p.2
  | none => 0

inductive Rule where
  /-- Every `fromT` node has a `kind` edge to a non-frontier `toT` node. -/
  | structural (fromT kind toT : Nat)
  /-- Every `kind` edge (to `target`, when given) carries one of `req`. -/
  | provenance (kind : Nat) (target : Option Nat) (req : List Nat)
  /-- Every `t` node carries `field` non-empty. -/
  | ownership (t field : Nat)
  deriving DecidableEq, Repr

/-! ### What a violation is -/

def satisfiesStructural (g : G) (kind toT n : Nat) : Bool :=
  g.edges.any fun e => e.src == n && e.kind == kind && mem (maskOf g.types toT) e.dst && !mem g.frontier e.dst

/-- Node `n` violates a node rule in `g`. -/
def specNode (g : G) : Rule → Nat → Bool
  | .structural fromT kind toT, n => mem (maskOf g.types fromT) n && !satisfiesStructural g kind toT n
  | .ownership t field, n => mem (maskOf g.types t) n && !mem (maskOf g.fields field) n
  | .provenance .., _ => false

/-- Edge `e` violates an edge rule in `g`. -/
def specEdge (g : G) : Rule → PEdge → Bool
  | .provenance kind target req, e =>
      g.edges.contains e && e.kind == kind && target.all (· == e.dst) &&
        !mem g.dep e.src && !mem g.dep e.dst && !mem g.session e.src && !mem g.session e.dst &&
        !req.contains e.prov
  | _, _ => false

/-! ### Deciding it fast -/

def structStep (g : G) (kind toT : Nat) (m : Nat) (e : PEdge) : Nat :=
  if e.kind == kind && mem (maskOf g.types toT) e.dst && !mem g.frontier e.dst then m ||| (1 <<< e.src) else m

/-- The nodes that satisfy a structural rule, as one mask. -/
def satMask (g : G) (kind toT : Nat) : Nat := g.edges.foldl (structStep g kind toT) 0

def nodeViolFast (g : G) : Rule → Nat → Bool
  | .structural fromT kind toT, n => mem (maskOf g.types fromT) n && !mem (satMask g kind toT) n
  | r, n => specNode g r n

/-- The node-rule subject mask of `r` in `g`: no node outside it can violate `r`. -/
def subject (g : G) : Rule → Nat
  | .structural fromT _ _ => maskOf g.types fromT
  | .ownership t _ => maskOf g.types t
  | .provenance .. => 0

def checkRule (base head : G) (bound : Nat) (r : Rule) : Bool :=
  decide (subject head r < 2 ^ bound) &&
  ((List.range bound).all fun n => !nodeViolFast head r n || nodeViolFast base r n) &&
  head.edges.all fun e => !specEdge head r e || specEdge base r e

/-- No rule has a violation in head that it didn't already have in base. -/
def check (base head : G) (bound : Nat) (rules : List Rule) : Bool :=
  rules.all (checkRule base head bound)

/-! ### The fast decision is the plain one -/

theorem testBit_or_shift (m s n : Nat) :
    (m ||| (1 <<< s)).testBit n = (m.testBit n || s == n) := by
  rw [Nat.testBit_or, Nat.one_shiftLeft, Nat.testBit_two_pow]
  cases h : s == n
  · have : s ≠ n := by simpa using h
    simp [this]
  · have : s = n := by simpa using h
    simp [this]

theorem mem_foldl_struct (g : G) (kind toT n : Nat) :
    ∀ (es : List PEdge) (m : Nat), mem (es.foldl (structStep g kind toT) m) n =
      (mem m n || es.any fun e => e.src == n && e.kind == kind && mem (maskOf g.types toT) e.dst &&
        !mem g.frontier e.dst)
  | [], m => by simp
  | e :: es, m => by
    rw [List.foldl_cons, mem_foldl_struct g kind toT n es, List.any_cons]
    unfold structStep
    generalize hc : (e.kind == kind && mem (maskOf g.types toT) e.dst && !mem g.frontier e.dst) = c
    have hc' : (e.src == n && e.kind == kind && mem (maskOf g.types toT) e.dst && !mem g.frontier e.dst)
        = (e.src == n && c) := by rw [← hc]; simp only [Bool.and_assoc]
    rw [hc']
    generalize (es.any fun e => e.src == n && e.kind == kind && mem (maskOf g.types toT) e.dst &&
        !mem g.frontier e.dst) = rest
    cases c
    · simp
    · simp only [if_true, mem, testBit_or_shift, Bool.true_and, Bool.and_true]
      cases m.testBit n <;> cases e.src == n <;> cases rest <;> rfl

theorem nodeViolFast_eq (g : G) (r : Rule) (n : Nat) : nodeViolFast g r n = specNode g r n := by
  cases r with
  | structural fromT kind toT =>
    simp only [nodeViolFast, specNode, satMask, satisfiesStructural]
    rw [mem_foldl_struct]
    simp [mem]
  | provenance => rfl
  | ownership => rfl

theorem specNode_subject (g : G) (r : Rule) (n : Nat) (h : specNode g r n = true) :
    mem (subject g r) n = true := by
  cases r with
  | structural => simp only [specNode, Bool.and_eq_true] at h; exact h.1
  | ownership => simp only [specNode, Bool.and_eq_true] at h; exact h.1
  | provenance => simp [specNode] at h

/-- A passing check means every violation of every encoded rule in head was already one in base. -/
theorem check_sound (base head : G) (bound : Nat) (rules : List Rule)
    (h : check base head bound rules = true) :
    ∀ r ∈ rules, (∀ n, specNode head r n = true → specNode base r n = true) ∧
      (∀ e, specEdge head r e = true → specEdge base r e = true) := by
  intro r hr
  simp only [check, List.all_eq_true] at h
  have hc := h r hr
  simp only [checkRule, Bool.and_eq_true, decide_eq_true_eq, List.all_eq_true, List.mem_range,
    Bool.or_eq_true, Bool.not_eq_true'] at hc
  obtain ⟨⟨hb, hn⟩, he⟩ := hc
  refine ⟨fun n hv => ?_, fun e hv => ?_⟩
  · have hlt : n < bound := by
      have hm := specNode_subject head r n hv
      simp only [mem] at hm
      exact Nat.lt_of_not_le fun hle =>
        absurd hm (by rw [Nat.testBit_lt_two_pow (Nat.lt_of_lt_of_le hb (Nat.pow_le_pow_right (by decide) hle))]; decide)
    rcases hn n hlt with h1 | h1
    · rw [nodeViolFast_eq] at h1; rw [h1] at hv; contradiction
    · rwa [nodeViolFast_eq] at h1
  · have hmem : e ∈ head.edges := by
      cases r with
      | provenance =>
        simp only [specEdge, Bool.and_eq_true, List.contains_iff_mem] at hv
        exact hv.1.1.1.1.1.1.1
      | _ => simp [specEdge] at hv
    rcases he e hmem with h1 | h1
    · rw [h1] at hv; contradiction
    · exact h1

/-! ### Counterexamples -/

inductive Violation where
  | node (rule : Nat) (n : Nat)
  | edge (rule : Nat) (e : PEdge)
  deriving Repr

/-- One line per violation for NEAT to read back: `node <rule> <n>` or `edge <rule> <src> <dst> <kind> <prov>`. -/
def Violation.render : Violation → String
  | .node r n => s!"node {r} {n}"
  | .edge r e => s!"edge {r} {e.src} {e.dst} {e.kind} {e.prov}"

/-- Every new violation, by rule index, for the report when `check` fails. -/
def newViolations (base head : G) (bound : Nat) (rules : List Rule) : List Violation :=
  (rules.zipIdx).flatMap fun (r, i) =>
    ((List.range bound).filter fun n => nodeViolFast head r n && !nodeViolFast base r n).map (.node i) ++
    (head.edges.filter fun e => specEdge head r e && !specEdge base r e).map (.edge i)

end NeatProofs.Policy
