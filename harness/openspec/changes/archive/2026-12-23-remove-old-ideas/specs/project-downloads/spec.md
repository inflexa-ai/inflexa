## ADDED Requirements

### Requirement: The text for an agent names data by its content

A prompt and a skill MUST name reference data by what it is: the dataset, its key columns, its identifier space, its organism, and its build. They MUST NOT say that a dataset is installed, provisioned, or listed in an inventory, because reference data is a file of the project or a download. For a dataset that can be absent, the text MUST say what the agent delivers without it.

The prompt of the conversation agent MUST tell the agent to add missing data to the project with a tool that it holds, and to ask the person to add the data when it holds none. No prompt speaks of an input of an analysis that a person adds.

#### Scenario: A skill needs a dataset that the project does not hold

- **WHEN** a reviewer reads the text of a skill about a dataset, for example the training set of a taxonomy step
- **THEN** the text names the dataset and its contract, says what to deliver when the agent cannot get it, and names no inventory and no default install

#### Scenario: The person names data that is not there

- **WHEN** a reviewer reads the data section of the conversation prompt
- **THEN** it speaks of the files of the project, and it names no input of the analysis

## MODIFIED Requirements

### Requirement: The agents look before a download

The project map MUST say that the files of the project, with the downloads, are below the folder of each source. The description of the listing tool MUST say that a listing of `/project` gives no file. The description of `download` MUST say that the same data from another source transfers again.

#### Scenario: The project holds the genome from another source

- **WHEN** the project holds the human genome of one URL, and a person asks if the genome is available
- **THEN** the agent names the file that the project holds, and it calls no `download`
