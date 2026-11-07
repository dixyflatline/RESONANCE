#!/usr/bin/env node
// Prints a strong random ENGINE_KEY (32 characters, letters, digits, - and _). Make a new one for every show.
//   npm run keygen
const crypto = require('crypto');
const key = crypto.randomBytes(24).toString('base64url');
console.log(key);
console.error('\nUse it like this (the key is the password to your engine; do not put it in git or on the poster):\n  ENGINE_KEY=' + key + ' PUBLIC_URL=https://play.01melody.com npm start\nThen open the engine as: http://localhost:8080/engine?key=' + key + '\n');
