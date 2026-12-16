---
section: added
---

- **Model scores on the control page.** A new **Control** page in the sidebar shows, per provider and model across every project, how much finished factory work was accepted, sent back (revise rounds after a review asked for changes or a check failed) and failed, with builders and reviewers kept apart. Pick 7, 30 or 90 days; rows with few finished items are labelled as a small sample, and a model with no finished work shows no row (no data, not zero failures). A model with too many failures can be dropped from the choices new work uses right from the table (the existing model-picker hide, with undo), without editing config by hand. The figures are the factory scorecards aggregated across projects, not a second tracking pipeline. API: `GET /api/control/model-scores?days=7|30|90` (`ControlModelScores`).
