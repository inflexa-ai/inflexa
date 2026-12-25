## MODIFIED Requirements

### Requirement: A resume renews the run credential first

When a host resumes work whose rows hold a run session, `WorkSurface.resume` SHALL call `RunAuthorizer.renew` one time for the work, with that run session and the `auth` of the session of the resume, before it sends a message. When the gate refuses, the resume SHALL give `{ kind: "refused", cause: "renewal_refused", reason }` with the reason of the host, SHALL send no message, and the work SHALL stay paused.

A stop or a retry can cancel the run during the renewal. The resume SHALL then revoke the authorization of the run under the session of the resume with `RunAuthorizer.revokeByMandateId`, and give `not_found`. For a different terminal status, it SHALL give `not_found` and revoke nothing, because the body of the run revokes its authorization at its end. When the resume refuses after the renewal because a wait belongs to another person, it SHALL suspend the run credential again with `RunAuthorizer.suspend`, because the work stays paused.

#### Scenario: A renewal opens the way

- **GIVEN** a paused run with a run session
- **WHEN** a host resumes it and the host renews the credential
- **THEN** the resume gives `resumed`, and the run sends its request again

#### Scenario: A refused renewal keeps the work paused

- **GIVEN** a paused run with a run session
- **WHEN** a host resumes it and the host refuses the renewal with the reason `r`
- **THEN** the resume gives `{ kind: "refused", cause: "renewal_refused", reason: "r" }`, the row stays, and the run sends nothing

#### Scenario: A retry wins during the renewal

- **GIVEN** a paused run, and a host that renews its credential for a resume
- **WHEN** a retry ends the run before the resume takes the lock of the run
- **THEN** the resume gives `not_found`, and the authorization of the run is revoked

#### Scenario: A step of another person pauses during the renewal

- **GIVEN** a paused run, and a host that renews its credential for a resume
- **WHEN** a wait of another person is in the work after the renewal
- **THEN** the resume gives `refused` with the cause `other_person`, and the run credential is suspended again
