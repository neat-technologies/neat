/-
NEAT's graph as finite data (ADR-281). Nodes are numbered; NEAT's TypeScript side
interns node ids, edge types and provenances into numbers and writes the instance.
A node set is a bitmask: node `n` is in `s` when bit `n` of `s` is set, which the
kernel checks with GMP arithmetic, so a certificate over a large graph stays cheap.
Every claim proven here is a property of this data, which is NEAT's extracted graph,
not of the program the graph was extracted from.
-/
namespace NeatProofs.Graph

structure Edge where
  src : Nat
  dst : Nat
  kind : Nat
  deriving DecidableEq, Repr

/-- Membership in a bitmask node set. -/
@[inline] def mem (s : Nat) (n : Nat) : Bool := s.testBit n

/-- `b` is reachable from `a` through edges whose kind `follow` accepts. -/
inductive Reach (es : List Edge) (follow : Nat → Bool) : Nat → Nat → Prop
  | refl (a : Nat) : Reach es follow a a
  | tail {a b : Nat} (e : Edge) : Reach es follow a b → e ∈ es → follow e.kind = true →
      e.src = b → Reach es follow a e.dst

/-- `s` is closed under the followed edges: no followed edge leaves it. -/
def closed (es : List Edge) (follow : Nat → Bool) (s : Nat) : Bool :=
  es.all fun e => !follow e.kind || !mem s e.src || mem s e.dst

theorem closed_reach {es : List Edge} {follow : Nat → Bool} {s a b : Nat}
    (hc : closed es follow s = true) (ha : mem s a = true) (hr : Reach es follow a b) :
    mem s b = true := by
  induction hr with
  | refl => exact ha
  | tail e _ he hf hsrc ih =>
    simp only [closed, List.all_eq_true] at hc
    have := hc e he
    simp only [Bool.or_eq_true, Bool.not_eq_true'] at this
    rcases this with (h | h) | h
    · rw [hf] at h; contradiction
    · rw [hsrc, ih] at h; contradiction
    · exact h

/-- A no-path certificate: a closed set holding the start and none of the targets. -/
def noPathCert (es : List Edge) (follow : Nat → Bool) (start : Nat) (targets : List Nat)
    (s : Nat) : Bool :=
  mem s start && closed es follow s && targets.all fun t => !mem s t

/-- A checked certificate proves no followed path from `start` reaches any target. -/
theorem no_path {es : List Edge} {follow : Nat → Bool} {start : Nat} {targets : List Nat}
    {s : Nat} (h : noPathCert es follow start targets s = true) :
    ∀ t ∈ targets, ¬ Reach es follow start t := by
  intro t ht hr
  simp only [noPathCert, Bool.and_eq_true, List.all_eq_true, Bool.not_eq_true'] at h
  obtain ⟨⟨hs, hc⟩, hts⟩ := h
  have := closed_reach hc hs hr
  rw [hts t ht] at this
  contradiction

/-- `path` is a chain of followed edges from `a` to `b`. -/
def isPath (es : List Edge) (follow : Nat → Bool) : Nat → Nat → List Edge → Bool
  | a, b, [] => a == b
  | a, b, e :: rest => e.src == a && follow e.kind && es.contains e && isPath es follow e.dst b rest

theorem reach_prepend {es : List Edge} {follow : Nat → Bool} {a c : Nat} (e : Edge)
    (he : e ∈ es) (hf : follow e.kind = true) (hsrc : e.src = a)
    (hr : Reach es follow e.dst c) : Reach es follow a c := by
  induction hr with
  | refl => exact Reach.tail e (Reach.refl a) he hf hsrc
  | tail e' _ he' hf' hsrc' ih => exact Reach.tail e' ih he' hf' hsrc'

/-- A checked path is a real path in the graph. -/
theorem isPath_reach {es : List Edge} {follow : Nat → Bool} :
    ∀ (p : List Edge) (a b : Nat), isPath es follow a b p = true → Reach es follow a b
  | [], a, b, h => by
    simp only [isPath, beq_iff_eq] at h
    exact h ▸ Reach.refl a
  | e :: rest, a, b, h => by
    simp only [isPath, Bool.and_eq_true, beq_iff_eq, List.contains_iff_mem] at h
    obtain ⟨⟨⟨hsrc, hf⟩, he⟩, hrest⟩ := h
    exact reach_prepend e he hf hsrc (isPath_reach rest e.dst b hrest)

end NeatProofs.Graph
