# Device Control Software Architecture Analysis

## Part 1. Complete Work-Item Framework

### 1. Scope

A six-dimension framework that enumerates every work item of the device control software architecture for the automated microwave measurement system, and the route from that enumeration to a complete system.

A **work item** is anything the system must do or the team must prepare. Completeness is checked along each axis separately; no single axis is complete by itself. Four dimensions enumerate work items; two check each item.

### 2. Dimensions

| # | Dimension | Matrix | Axis | Exhaustiveness criterion | Basis |
|---|---|---|---|---|---|
| 1 | Purpose | Purpose chain | Goal → algorithm capability → data product → measurement → device capability | Every goal traces down to device capabilities. Every data product and device capability traces up to a goal. Items that cannot be traced are justified or removed. | KAOS goal refinement, impact mapping |
| 2 | Execution | Session main line | Time, from power-on to data delivery | Every step has an owner module, inputs, outputs, entry and exit conditions. Every data product has exactly one producing step and at least one consuming step. | Use cases (main scenario and extensions) |
| 3 | Module | Modules and couplings | Module × module | Diagonal: each module's hardware, driver, configuration, calibration data, health metrics. Off-diagonal: what crosses each pair (data, control, RF, mechanical, timing), its direction and contract. Empty cells must state "no coupling". | DSM, N² chart, ICD |
| 4 | Time | Full journey | Life cycle × role | Life-cycle phases: development, installation and calibration, routine operation, recalibration, upgrade, hardware replacement, archiving. Each role walks through all of them: algorithm user, operator, maintainer, later data reuser. | ISO/IEC/IEEE 15288 |
| 5 | Accident space | Exception branches | Applied to every row of Dimensions 1–4 | Each row states the failure or deviation, the detection signal, the automatic response, how to recover and resume, what is logged, who is notified. | FMEA, STPA, HAZOP, KAOS obstacle analysis |
| 6 | Entropy | Governance obligations | Applied to every row of Dimensions 1–4 | Safety limits; data rules (naming, units, coordinate frames, timestamps, schema versions); calibration validity and invalidation conditions; reproducibility; budget. Every obligation becomes a mechanism that runs. | ATAM quality scenarios, FAIR |

### 3. Rules

1. **Per-row check.** Every row of every dimension answers what, how, where, who, when, and why.
2. **Environment assumptions.** Conditions outside the system boundary that it relies on (the operator places the correct target, room temperature is stable, the network is available) are listed separately and feed Dimension 5.
3. **Interlocking.** Dimension 2 is the spine. Dimensions 5 and 6 are columns on the same row they check.
4. **Orphans.** An item with no upstream purpose or no downstream consumer is either justified or removed.
5. **Living documents.** Every real incident adds a row to Dimension 5. Every new obligation adds a row to Dimension 6.

### 4. Row schemas

| Dimension | Columns |
|---|---|
| 1 | Goal, algorithm capability, data product, measurement, device capability, environment assumption |
| 2 | Step, owner module, inputs, outputs, entry condition, exit condition, exceptions (D5), governance (D6) |
| 3, diagonal | Module, hardware, driver, configuration, calibration data, health metrics |
| 3, off-diagonal | Module A → module B, what crosses, type, direction, contract (schema, units, frame, rate, latency), behavior on failure |
| 4 | Life-cycle phase, role, work item, preconditions, output, owner |
| 5 | Row reference, failure or deviation, detection signal, automatic response, recovery and resume, logged, notify |
| 6 | Row reference, safety limits, data rules, calibration validity, reproducibility, budget |

Example of one row of Dimension 2 with Dimensions 5 and 6 attached:

| Step | Owner module | Outputs | Exceptions (D5) | Governance (D6) |
|---|---|---|---|---|
| Arm reaches pose | Arm driver, inverse kinematics | Target pose, joint commands, encoder readings, actual pose | Timeout; sweep starts before the arm settles; actual pose out of tolerance | Workspace box, speed limits |

### 5. Data product layers

The output of Dimension 1 for this system.

| Layer | Contents |
|---|---|
| Raw | VNA raw complex S-parameters and instrument state, raw joint encoder readings, stage readings, raw camera frames |
| Calibration | VNA calibration, hand-eye and stage-axis calibration, empty-field position library, antenna phase center, validity and invalidation condition of each |
| Scene | Target geometry (point cloud, mesh, support mask), target registry (material, nominal parameters) |
| Process | Task intent, commanded versus actual execution of each step, agent decisions and their basis |
| Result | Scattered field, reconstructed permittivity and uncertainty, solver configuration |
| Operations | Temperature, drift monitoring, alarms, software and firmware versions |

1. The raw layer is immutable and lossless, with metadata sufficient to re-derive every higher layer.
2. Every data product has a data contract: producer, consumers, schema, units, coordinate frame, timestamp, uncertainty, version.

## Part 2. From the Framework to a Complete System

### 6. Two layers of execution

Event planning has one layer of execution: people on dates. System design has two:

- **Runtime layer.** Modules execute operations in an order set by data and control dependencies and by timing budgets. Running the six steps here produces the design.
- **Build layer.** People execute development tasks on dates. Running the same six steps here produces the project. This is the event-planning procedure, unchanged.

Event planning goes straight from enumeration to scheduling because its system (people and dates) is given. System design has one step in between: fixing boundaries, contracts, and ownership.

### 7. The six steps at the runtime layer

| Step | Event planning | Runtime layer | What changes |
|---|---|---|---|
| 1 Normalize | Each item written in one standard form | Each operation written with contract fields: trigger, input and output data, timing budget, failure behavior, verification | The entry carries its contract |
| 2 Dependency DAG | Ordering of tasks | Data dependencies (who produces, who consumes) and control dependencies (who triggers whom). The main line is a linear spine; the measurement loop inside it is a cycle with a stop condition | No longer a pure DAG |
| 3 Classify and cluster | Group similar items | The clusters are the module boundaries | Clustering becomes an architecture decision |
| 4 Assign to people | Item → person | Operation → module; decision → executor (human, LLM agent, numeric policy, fixed logic, device firmware); module → person | One more level |
| 5 Topological sort and date anchoring | Schedule | Ordering only inside one measurement iteration; anchors are timing budgets and triggers (settling time, timeout, timestamp alignment); the target is cycle time | Dates become timing budgets |
| 6 Responsibility matrix | Person × item | Module × operation, person × module, data product × producers and consumers | Three tables |

Two dimensions differ most from event planning:

- **Accident space.** A contingency prepared for people becomes implemented behavior, verified by fault injection, plus a generic safe state for exceptions that were not enumerated.
- **Entropy.** A one-time compliance check becomes a mechanism that runs, for example a calibration validity check at startup, schema validation before writing, periodic drift re-measurement.

### 8. Landing point

Event planning lands on "every item has a person and a date". Here each dimension lands on a different artifact:

| Dimension | Lands on |
|---|---|
| Purpose | **Data contracts**: schema, units, coordinate frames, timestamps, and acceptance criteria of each data product layer. This is the device's end product. |
| Execution | **Runtime control model**: state machine of the main line, stop condition of the measurement loop, timing budget of each step |
| Module | **Interface contracts and allocation tables**: what crosses each pair of modules; which module owns which operation |
| Accident space | **Exception transitions and tests**: exception branches in the state machine, fault-injection list, generic safe state |
| Entropy | **Enforcement mechanisms**: one running check or monitor per obligation |
| Time | **Project plan**: dependencies, people, and dates for development, calibration, and maintenance tasks, scheduled with the six steps |

Completion criterion: every row of the six dimensions points to its artifact, or is explicitly deferred with a reason.

The first five artifacts are the design. Once they are fixed, modules can be built in parallel against their contracts. The sixth is the project.

### 9. Item states

Each row carries one state: listed → structured → contracted → built → accepted, or deferred.

- **Complete enumeration**: every row is present, judged by the exhaustiveness criteria.
- **Complete system**: every row that is not deferred has reached accepted.

### 10. Five stages

Starting point: the list of goals (current and planned), the system boundary, and the environment assumptions.

Run the five stages once for breadth, producing a skeleton in which every dimension reaches only its minimum depth. Then run them again for each slice, adding depth.

| Stage | Does | Output | Completion criterion |
|---|---|---|---|
| 1 Enumerate | Fill Dimensions 1–4 in order 1, 2, 3, 4 | Rows of the four dimensions | Every goal traced to a device capability; every data product produced and consumed; every pair of modules accounted for |
| 2 Structure | Write each row as a numbered entry with contract fields; draw the data-dependency and control-dependency graphs; cluster to module boundaries; assign operations to modules and decisions to executors | Entry register, two graphs, allocation tables, skeleton of the main-line state machine | The only unbounded cycle is the measurement loop, and it has a stop condition; every retry has an upper bound |
| 3 Contract | Write the artifacts of Section 8; apply Dimensions 5 and 6 to every row | Data contracts, interface contracts, runtime control model, exception transitions, enforcement mechanisms, acceptance test list | Every row points to an artifact or is deferred |
| 4 Build in slices | Derive development tasks from the artifacts and schedule them with the six steps; implement slice by slice and accept each slice | A running system that grows slice by slice | All acceptance tests of the slice pass |
| 5 Accept and operate | Accept the whole system on a known target; feed incidents back into the dimensions | Living documents and mechanisms | Section 12 |

### 11. Slices

Every slice passes through all six dimensions and only adds depth. Exception handling and governance are never left to the end.

| Slice | New capability | Required exception handling | Required enforcement mechanisms |
|---|---|---|---|
| 1 Single measurement | Arm to one pose, VNA sweep, one record written; the phase-repeatability experiment, which sets the frequency band | Stop on timeout, out-of-bounds, VNA error | Workspace box, speed limits, emergency stop, raw records immutable |
| 2 Static chain | Stage, camera, calibration register, empty-field library, validation on a known target | Reject stale calibration; no sweep before settling; pose out of tolerance | Calibration validity check at startup, reference-pose drift re-measurement, schema validation before writing |
| 3 Reconstruction online | Round trip to the server, data contracts of the result layer | Hold safely on server timeout or failure | Results carry solver and code versions |
| 4 Adaptive loop | Uncertainty, point selection, stop condition, budget | Reject unreachable points; stop at budget when not converged | Every decision and its basis logged, exploration anchors |
| 5 LLM orchestration and long-term operation | Tool layer, automatic target swap, batch data sets | Reject invalid tool calls; unknown exceptions enter the generic safe state and notify a human | Interlocks the LLM cannot bypass, schema upgrades carry versions, incident feedback process |

### 12. Criteria for a complete system

- **Purpose.** Every goal has a data product delivered, and it passes its acceptance criteria.
- **Execution.** One session runs to the end without intervention; the measurement loop stops on its stop condition.
- **Module.** Every interface passes its contract test; modules can be replaced individually.
- **Accident space.** Every enumerated exception passes fault injection; exceptions that were not enumerated enter the generic safe state.
- **Entropy.** Every obligation has a running mechanism; an expired calibration is blocked; data can still be reused a year later.
- **Time.** Recalibration, upgrade, and hardware replacement each have a procedure that has been rehearsed.

## References

- [ISO/IEC/IEEE 42010:2022, Architecture description](https://www.evs.ee/en/iso-iec-ieee-42010-2022): viewpoints and views.
- [Zachman Framework](https://www.visual-paradigm.com/guide/enterprise-architecture/what-is-zachman-framework): the six interrogatives.
- ISO/IEC/IEEE 15288, System life cycle processes.
- [van Lamsweerde and Letier, Handling Obstacles in Goal-Oriented Requirements Engineering, IEEE TSE 2000](https://webperso.info.ucl.ac.be/~avl/gore.php).
- [Eppinger and Browning, Design Structure Matrix Methods and Applications, MIT Press 2012](https://plmadvisors.com/tools/plm-library/eppinger-browning-design-structure-matrix).
- AIAG and VDA FMEA Handbook, 1st ed., 2019.
- [Leveson, STPA: A New Hazard Analysis Technique, in A Systems Approach to Risk Management, MIT Press](https://direct.mit.edu/oa-monograph/chapter-pdf/2280535/9780262298247_cal.pdf).
- [Tom et al., Self-Driving Laboratories for Chemistry and Materials Science, Chemical Reviews 124(16), 2024](https://pubs.acs.org/chreay/article/124/16/9633/154652/Self-Driving-Laboratories-for-Chemistry-and).
