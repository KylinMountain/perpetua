# Vision

Perpetua is a personal AI employee responsible for the ongoing stewardship of a portfolio of projects. A side project, publication, or research effort should keep making useful progress when its owner turns their attention elsewhere.

The **Human Owner** sets strategy, chooses goals and success criteria, decides what authority and resources to delegate, and resolves decisions that change direction, risk, or commitments. **Perpetua** monitors the portfolio, finds gaps between project state and those goals, plans the next useful action, delegates work to a suitable agent, and checks what actually changed. Routine coordination belongs to Perpetua. The owner can pause work or withdraw authority at any time.

Success is a traceable change in project state that advances a goal, or a justified choice to wait when further work has no value. A running daemon, a completed task, and a model's summary each provide limited evidence. The owner should be able to return after several missed check-ins and see what advanced, what stalled, what it cost, and which decisions now require their judgment.

Projects may have different cadences and constraints. One project can wait for a publishing decision while another verifies an engineering change. A project that has met its goal or lacks a worthwhile action should release capacity and record when, or on what event, it will be reconsidered.

The initial scope is one owner, a trusted host, and explicitly authorized workspaces and integrations. Distributed execution, broad third-party access, and strong isolation are separate design decisions. The [requirements](01-requirements.md) define product behavior and the [evidence audit](personal-employee-gap.md) describes current support.
