-- `lake env lean Audit.lean` prints the axioms each headline theorem rests on.
-- CI fails if any line names something beyond propext, Classical.choice, Quot.sound.
import NeatProofs
#print axioms NeatProofs.Gate.passed_implies_required_ran
#print axioms NeatProofs.Gate.passed_implies_no_required_nonpass
#print axioms NeatProofs.Gate.failed_or_missing_blocks
#print axioms NeatProofs.Gate.verdict_ignores_nonrequired
#print axioms NeatProofs.Graph.no_path
#print axioms NeatProofs.Graph.isPath_reach
#print axioms NeatProofs.Policy.check_sound
#print axioms NeatProofs.Conditions.allHold_sound
#print axioms NeatProofs.Conditions.holds_sound
#print axioms NeatProofs.OpenApi.check_sound
#print axioms NeatProofs.OpenApi.checkAll_sound
#print axioms NeatProofs.OpenApi.new_unimplemented
#print axioms NeatProofs.OpenApi.new_undeclared
