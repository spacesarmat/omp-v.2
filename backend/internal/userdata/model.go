// Package userdata holds the server-side sync domain (plan 4): the per-account
// seq allocator, the syncable-entity service and the QR-pairing state.
//
// Task 4.1 scope: the schema (migrations/0002_userdata.sql), the monotonic
// per-account seq, and the first personal profile («Мой профиль», adult) an
// account gets on creation - the virtual FAMILY_PROFILE_ID never stores data.
package userdata

import (
	"errors"
	"time"

	"github.com/google/uuid"
)

// FamilyProfileID is the VIRTUAL family screen (spec: «User Data and Sync»).
// It aggregates data of familyVisible profiles and never stores data of its
// own: no profile row, no progress/history/watchlist ownership.
var FamilyProfileID = uuid.MustParse("00000000-0000-0000-0000-000000000001")

// FirstProfileName is the first personal profile every account gets on
// creation (spec: legacy data migrates into «Мой профиль», adult).
const FirstProfileName = "Мой профиль"

// ErrFamilyProfileReadOnly rejects any data ownership under the virtual
// family screen (spec rule 8 / PROFILE_FAMILY_READONLY).
var ErrFamilyProfileReadOnly = errors.New("userdata: family profile is read-only")

// ValidateDataProfileID rejects the virtual family screen as a data owner.
func ValidateDataProfileID(profileID uuid.UUID) error {
	if profileID == FamilyProfileID {
		return ErrFamilyProfileReadOnly
	}
	return nil
}

// newUUID is a test/helper convenience for fresh entity ids.
func newUUID() uuid.UUID { return uuid.New() }

// nowFn is injectable for deterministic timestamps in tests.
var nowFn = func() time.Time { return time.Now().UTC() }
