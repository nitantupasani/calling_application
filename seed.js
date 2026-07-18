const bcrypt = require('bcryptjs');

// Seed users for local testing. Passwords hashed at boot.
const SEED_USERS = [
  { id: 1, username: 'alice', name: 'Alice Kumar', password: 'password123' },
  { id: 2, username: 'bob', name: 'Bob Sharma', password: 'password123' },
  { id: 3, username: 'carol', name: 'Carol Mehta', password: 'password123' },
];

function loadUsers() {
  return SEED_USERS.map((u) => ({
    id: u.id,
    username: u.username,
    name: u.name,
    passwordHash: bcrypt.hashSync(u.password, 10),
  }));
}

module.exports = { loadUsers };
