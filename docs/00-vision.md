# Vision

Perpetua is a personal AI employee responsible for the ongoing stewardship of a portfolio of projects. A side project, publication, or research effort should keep making useful progress when its owner turns their attention elsewhere.

## Product goal

Let the Human Owner delegate ongoing responsibility for several projects by providing goals, priorities, delegated authority, and limits. Perpetua keeps track of what each project needs, decides where to put effort, carries out authorized work, and judges progress from evidence. The owner can step away and return to verified outcomes, unresolved risks, and the few decisions that require their judgment.

## Responsibilities

The **Human Owner** sets strategy, chooses goals and success criteria, decides what authority and resources to delegate, and resolves decisions that change direction, risk, or commitments. **Perpetua** monitors the portfolio, finds gaps between project state and those goals, plans the next useful action, delegates work to a suitable agent, and checks what actually changed. Routine coordination belongs to Perpetua. The owner can pause work or withdraw authority at any time.

The handoff starts with outcomes and boundaries. Perpetua discovers work from project conditions and carries its responsibility forward through completed work, failures, approval waits, and changes in executor. It maintains project memory and spends both operating resources and the owner's attention according to the portfolio's needs.

Success is a traceable change in project state that advances a goal, or a justified choice to wait when further work has no value. A running daemon, a completed task, and a model's summary each provide limited evidence. The owner should be able to return after several missed check-ins and see what advanced, what stalled, what it cost, and which decisions now require their judgment.

Projects may have different cadences and constraints. One project can wait for a publishing decision while another verifies an engineering change. A project that has met its goal or lacks a worthwhile action should release capacity and record when, or on what event, it will be reconsidered.

The [requirements](01-requirements.md) define this product behavior. The [portfolio handoff scenario](acceptance-criteria.md#portfolio-handoff) defines the evidence for accepting it. The [implementation audit](personal-employee-gap.md) tracks current support separately.
