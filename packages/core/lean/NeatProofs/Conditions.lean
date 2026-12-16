/-
Conditions an agent states about its own change (ADR-281, target 4).

The language is a small set of graph predicates over the base graph and the head
graph of the change, both encoded as in `Policy`. Each one is decided here, and
`holds_sound` gives each one its plain meaning. Everything is a property of NEAT's
graph of the code, not of the code.
-/
import NeatProofs.Graph
import NeatProofs.Policy

namespace NeatProofs.Conditions
open NeatProofs.Graph (mem Edge Reach noPathCert no_path)
open NeatProofs.Policy (G PEdge maskOf)

/-- An edge pattern: `none` matches anything. -/
structure Pattern where
  src : Option Nat
  dst : Option Nat
  kind : Option Nat
  deriving DecidableEq, Repr

def Pattern.matches (p : Pattern) (e : PEdge) : Bool :=
  p.src.all (· == e.src) && p.dst.all (· == e.dst) && p.kind.all (· == e.kind)

def sameEdge (a b : PEdge) : Bool := a.src == b.src && a.dst == b.dst && a.kind == b.kind

/-- The edges with neither endpoint in the node set `through`: the graph once those nodes
are taken out. -/
def avoiding (es : List Edge) (through : Nat) : List Edge :=
  es.filter fun e => !mem through e.src && !mem through e.dst

inductive Cond where
  /-- No path from `src` to `dst` in head over `kinds` edges. `cert` is NEAT's closed set. -/
  | noPath (src dst : Nat) (kinds : List Nat) (cert : Nat)
  /-- Every head edge matching the pattern was already in base. -/
  | noNewEdge (p : Pattern)
  /-- The head still has an edge `src -kind-> dst`. -/
  | keepsEdge (src dst kind : Nat)
  /-- No node of type `t` in head that base didn't have. -/
  | noNewNodeOfType (t : Nat)
  /-- Every head path from `src` to `dst` over `kinds` edges visits a node in the mask
  `through` (ADR-297): no path once those nodes are taken out, and it holds outright when
  `src` or `dst` is one of them. `cert` is NEAT's closed set over the remaining edges. -/
  | noPathAvoiding (src dst : Nat) (kinds : List Nat) (through : Nat) (cert : Nat)
  deriving DecidableEq, Repr

def plain (g : G) : List Edge := g.edges.map fun e => ⟨e.src, e.dst, e.kind⟩

def holds (base head : G) : Cond → Bool
  | .noPath src dst kinds cert => noPathCert (plain head) (kinds.contains ·) src [dst] cert
  | .noNewEdge p => head.edges.all fun e => !p.matches e || base.edges.any (sameEdge e)
  | .keepsEdge src dst kind => head.edges.any fun e => e.src == src && e.dst == dst && e.kind == kind
  | .noNewNodeOfType t => (maskOf head.types t &&& maskOf base.types t) == maskOf head.types t
  | .noPathAvoiding src dst kinds through cert =>
      mem through src || mem through dst ||
        noPathCert (avoiding (plain head) through) (kinds.contains ·) src [dst] cert

/-- What each condition means once `holds` decides it true. -/
def Meaning (base head : G) : Cond → Prop
  | .noPath src dst kinds _ => ¬ Reach (plain head) (kinds.contains ·) src dst
  | .noNewEdge p => ∀ e ∈ head.edges, p.matches e = true →
      ∃ b ∈ base.edges, b.src = e.src ∧ b.dst = e.dst ∧ b.kind = e.kind
  | .keepsEdge src dst kind => ∃ e ∈ head.edges, e.src = src ∧ e.dst = dst ∧ e.kind = kind
  | .noNewNodeOfType t => ∀ n, mem (maskOf head.types t) n = true → mem (maskOf base.types t) n = true
  | .noPathAvoiding src dst kinds through _ =>
      mem through src = false → mem through dst = false →
        ¬ Reach (avoiding (plain head) through) (kinds.contains ·) src dst

theorem holds_sound (base head : G) (c : Cond) (h : holds base head c = true) : Meaning base head c := by
  cases c with
  | noPath src dst kinds cert =>
    exact no_path h dst (List.mem_singleton_self dst)
  | noNewEdge p =>
    intro e he hm
    simp only [holds, List.all_eq_true, Bool.or_eq_true, Bool.not_eq_true'] at h
    rcases h e he with h1 | h1
    · rw [h1] at hm; contradiction
    · obtain ⟨b, hb, hs⟩ := List.any_eq_true.mp h1
      simp only [sameEdge, Bool.and_eq_true, beq_iff_eq] at hs
      exact ⟨b, hb, hs.1.1.symm, hs.1.2.symm, hs.2.symm⟩
  | keepsEdge src dst kind =>
    simp only [holds] at h
    obtain ⟨e, he, hs⟩ := List.any_eq_true.mp h
    simp only [Bool.and_eq_true, beq_iff_eq] at hs
    exact ⟨e, he, hs.1.1, hs.1.2, hs.2⟩
  | noNewNodeOfType t =>
    intro n hn
    simp only [holds, beq_iff_eq] at h
    simp only [mem] at hn ⊢
    rw [← h, Nat.testBit_and] at hn
    simp only [Bool.and_eq_true] at hn
    exact hn.2
  | noPathAvoiding src dst kinds through cert =>
    intro hs hd
    simp only [holds, hs, hd, Bool.false_or] at h
    exact no_path h dst (List.mem_singleton_self dst)

/-- All the stated conditions hold. -/
def allHold (base head : G) (cs : List Cond) : Bool := cs.all (holds base head)

theorem allHold_sound (base head : G) (cs : List Cond) (h : allHold base head cs = true) :
    ∀ c ∈ cs, Meaning base head c := by
  intro c hc
  exact holds_sound base head c (List.all_eq_true.mp h c hc)

end NeatProofs.Conditions
