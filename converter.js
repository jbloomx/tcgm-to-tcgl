const API_CACHE_KEY = "ptcg_api_card_cache_v4";

function loadApiCache() {
  try {
    return JSON.parse(localStorage.getItem(API_CACHE_KEY) || "{}");
  } catch (e) {
    return {};
  }
}

function saveApiCache(cache) {
  try {
    localStorage.setItem(API_CACHE_KEY, JSON.stringify(cache));
  } catch (e) {}
}

function formatPtcglCode(apiCard) {
  return "";
}


async function fetchFromTcgdex(cardName) {
  const base = ["https:/", "api.tcgdex.net", "v2", "en", "cards"].join("/");
  const searchUrl = base + "?name=eq:" + encodeURIComponent(cardName);

  const res = await fetch(searchUrl);
  if (!res.ok) return [];
  const summaryList = await res.json();
  if (!Array.isArray(summaryList) || summaryList.length === 0) return [];

  // Fetch full details for the newest 4 printings to get attacks, abilities, and trainerType
  const recentSummaries = summaryList.slice(-4).reverse();
  const detailed = await Promise.all(
    recentSummaries.map(async function(item) {
      try {
        const detailRes = await fetch(base + "/" + encodeURIComponent(item.id));
        if (!detailRes.ok) return null;
        return await detailRes.json();
      } catch (e) {
        return null;
      }
    })
  );

  return detailed.filter(Boolean).map(function(c) {
    const subtypes = [];
    if (c.trainerType) subtypes.push(c.trainerType);
    if (c.energyType) subtypes.push(c.energyType);
    if (Array.isArray(c.subtypes)) subtypes.push(...c.subtypes);

    return {
      id: c.id,
      name: c.name,
      supertype: c.category || "Pokémon",
      subtypes: subtypes,
      number: c.localId || "",
      set: {
        id: (c.set && c.set.id) ? c.set.id : "",
        ptcgoCode: (c.set && c.set.tcgOnline) ? c.set.tcgOnline : ((c.set && c.set.id) ? c.set.id : "")
      },
      attacks: (c.attacks || []).map(function(a) { return a.name; }),
      abilities: (c.abilities || []).map(function(ab) { return ab.name; }),
      evolvesTo: c.evolvesTo || []
    };
  });
}

async function fetchCardCandidates(cardName) {
  const cache = loadApiCache();
  if (cache[cardName] && cache[cardName].length > 0) return cache[cardName];

  try {
    const candidates = await fetchFromTcgdex(cardName);
    if (candidates.length > 0) {
      cache[cardName] = candidates;
      saveApiCache(cache);
      return candidates;
    }
  } catch (err) {}

  return [];
}


function extractPlayerClues(cleanedLines, openingActives) {
  const clues = { P1: {}, P2: {} };
  const active = { P1: openingActives.P1, P2: openingActives.P2 };

  function ensureEntry(player, cardName) {
    if (!cardName || cardName === "Basic Pokémon" || cardName === "Pokémon") return;
    if (cardName.endsWith("Energy")) return;
    if (!clues[player][cardName]) {
      clues[player][cardName] = { attacks: new Set(), abilities: new Set(), evolvesTo: new Set() };
    }
  }

  ensureEntry("P1", openingActives.P1);
  ensureEntry("P2", openingActives.P2);

  for (const line of cleanedLines) {
    const player = getPlayerPrefix(line);
    const body = player ? line.slice(6) : line;

    if (player && body.startsWith("played ")) {
      ensureEntry(player, body.slice(7));
    }
    if (player && body.startsWith("evolved ") && body.includes(" into ")) {
      const parts = body.slice(8).split(" into ");
      ensureEntry(player, parts.at(0));
      ensureEntry(player, parts.at(1));
      if (clues[player][parts.at(0)]) clues[player][parts.at(0)].evolvesTo.add(parts.at(1));
      if (active[player] === parts.at(0)) active[player] = parts.at(1);
    }
    if (player && body.startsWith("retreated ") && body.includes(". New active: ")) {
      const parts = body.slice(10).split(". New active: ");
      ensureEntry(player, parts.at(0));
      ensureEntry(player, parts.at(1));
      active[player] = parts.at(1);
    }
    if (!player && body.includes(" was switched with ")) {
      const parts = body.split(" was switched with ");
      if (active.P1 === parts.at(0)) active.P1 = parts.at(1);
      else if (active.P2 === parts.at(0)) active.P2 = parts.at(1);
    }
    if (player && body.startsWith("activated ") && body.includes(" of ")) {
      const parts = body.slice(10).split(" of ");
      ensureEntry(player, parts.at(1));
      if (clues[player][parts.at(1)]) clues[player][parts.at(1)].abilities.add(parts.at(0));
    }
    if (player && body.startsWith("attacked with ")) {
      const atkName = body.slice(14);
      const mon = active[player];
      ensureEntry(player, mon);
      if (clues[player][mon]) clues[player][mon].attacks.add(atkName);
    }
  }

  return clues;
}

async function resolveCardInfo(cleanedLines, openingActives) {
  const clues = extractPlayerClues(cleanedLines, openingActives);
  const resolved = { P1: {}, P2: {} };
  const allCardNames = new Set([
    ...Object.keys(clues.P1),
    ...Object.keys(clues.P2)
  ]);

  const candidateMap = {};
  await Promise.all(
    Array.from(allCardNames).map(async function(name) {
      candidateMap[name] = await fetchCardCandidates(name);
    })
  );

  for (const player of ["P1", "P2"]) {
    for (const cardName of Object.keys(clues[player])) {
      const candidates = candidateMap[cardName] || [];
      if (candidates.length === 0) continue;

      const playerClue = clues[player][cardName];
      let bestCard = candidates.at(0);
      let bestScore = -1;

      for (const cand of candidates) {
        let score = 0;
        for (const atk of playerClue.attacks) {
          if (cand.attacks.includes(atk)) score += 10;
        }
        for (const ab of playerClue.abilities) {
          if (cand.abilities.includes(ab)) score += 10;
        }
        for (const evo of playerClue.evolvesTo) {
          if (cand.evolvesTo.includes(evo)) score += 5;
        }
        if (score > bestScore) {
          bestScore = score;
          bestCard = cand;
        }
      }

      resolved[player][cardName] = {
        tag: formatPtcglCode(bestCard),
        supertype: bestCard.supertype,
        subtypes: bestCard.subtypes
      };
    }
  }

  return resolved;
}

function getPlayerPrefix(line) {
  if (line.startsWith("[P1]: ")) return "P1";
  if (line.startsWith("[P2]: ")) return "P2";
  return "";
}

function isRootAction(line) {
  if (/^Player [12] wins/i.test(line)) return true;
  const player = getPlayerPrefix(line);
  if (!player) return false;
  const action = line.slice(6);
  return (
    action.startsWith("attacked with ") ||
    action.startsWith("played ") ||
    action.startsWith("activated ") ||
    action.startsWith("retreated ") ||
    action.startsWith("evolved ") ||
    action === "mulligan"
  );
}

function cleanRevertedActions(reversedLines) {
  const actionBlocks = [];
  let currentBlock = [];

  for (const line of reversedLines) {
    if (line === "Last action reverted") {
      if (currentBlock.length > 0) {
        actionBlocks.push(currentBlock);
        currentBlock = [];
      }
      if (actionBlocks.length > 0) {
        actionBlocks.pop();
      }
      continue;
    }

    if (isRootAction(line)) {
      if (currentBlock.length > 0) {
        actionBlocks.push(currentBlock);
      }
      currentBlock = [line];
    } else {
      currentBlock.push(line);
    }
  }

  if (currentBlock.length > 0) {
    actionBlocks.push(currentBlock);
  }

  return actionBlocks.flat();
}

function detectFirstPlayer(cleanedLines) {
  for (const line of cleanedLines) {
    if (line === "[P1]: started a new turn") return "P1";
    if (line === "[P2]: started a new turn") return "P2";
  }
  return "P1";
}

function isLikelyPokemon(cardName, cardMeta) {
  if (cardName.endsWith("Energy")) return false;
  if (cardMeta && cardMeta.supertype) {
    return cardMeta.supertype === "Pokémon";
  }
  return true;
}

function detectOpeningActives(cleanedLines, cardInfo) {
  const inferred = { P1: "", P2: "" };
  const benched = { P1: new Set(), P2: new Set() };
  let currentAttacker = "";

  for (const line of cleanedLines) {
    if (inferred.P1 && inferred.P2) break;
    const player = getPlayerPrefix(line);
    const body = player ? line.slice(6) : line;

    if (player && body.startsWith("played ")) {
      const card = body.slice(7);
      const meta = cardInfo && cardInfo[player] ? cardInfo[player][card] : null;
      if (isLikelyPokemon(card, meta)) {
        benched[player].add(card);
      }
    }
    if (player && body.startsWith("retreated ") && body.includes(". New active: ")) {
      const oldMon = body.slice(10).split(". New active: ").at(0);
      if (!inferred[player]) inferred[player] = oldMon;
    }
    if (player && body.startsWith("evolved ") && body.includes(" into ")) {
      const basic = body.slice(8).split(" into ").at(0);
      if (!inferred[player] && !benched[player].has(basic)) inferred[player] = basic;
    }
    if (!player && body.includes(" was switched with ")) {
      const oldMon = body.split(" was switched with ").at(0);
      if (!inferred.P1 && !benched.P1.has(oldMon)) inferred.P1 = oldMon;
      else if (!inferred.P2 && !benched.P2.has(oldMon)) inferred.P2 = oldMon;
    }
    if (player && body.startsWith("attacked with ")) currentAttacker = player;
    if (!player && body.includes(" took ") && body.endsWith(" damages") && currentAttacker) {
      const target = body.slice(0, -8).split(" took ").at(0);
      const defender = currentAttacker === "P1" ? "P2" : "P1";
      if (!inferred[defender] && !benched[defender].has(target)) inferred[defender] = target;
    }
  }

  return {
    P1: inferred.P1 || "Basic Pokémon",
    P2: inferred.P2 || "Basic Pokémon"
  };
}

function findNextActiveAfterKO(cleanedLines, startIndex, targetPlayer, cardInfo) {
  const newlyPlayed = new Set();
  const evolvedMap = {};
  let currentAttacker = "";

  for (let j = startIndex + 1; j < cleanedLines.length; j++) {
    const line = cleanedLines[j];
    const player = getPlayerPrefix(line);
    const body = player ? line.slice(6) : line;

    if (/^Player [12] wins/i.test(line)) return "";

    if (player === targetPlayer && body.startsWith("played ")) {
      const card = body.slice(7);
      const meta = cardInfo && cardInfo[targetPlayer] ? cardInfo[targetPlayer][card] : null;
      if (isLikelyPokemon(card, meta)) {
        newlyPlayed.add(card);
      }
    }

    if (player === targetPlayer && body.startsWith("evolved ") && body.includes(" into ")) {
      const parts = body.slice(8).split(" into ");
      evolvedMap[parts.at(1)] = parts.at(0);
    }

    if (player === targetPlayer && body.startsWith("retreated ") && body.includes(". New active: ")) {
      const oldMon = body.slice(10).split(". New active: ").at(0);
      return evolvedMap[oldMon] || oldMon;
    }

    if (!player && body.includes(" was switched with ")) {
      const oldMon = body.split(" was switched with ").at(0);
      if (!newlyPlayed.has(oldMon)) return evolvedMap[oldMon] || oldMon;
    }

    if (player && body.startsWith("attacked with ")) {
      currentAttacker = player;
    }

    if (!player && body.includes(" took ") && body.endsWith(" damages") && currentAttacker) {
      const defender = currentAttacker === "P1" ? "P2" : "P1";
      if (defender === targetPlayer) {
        const target = body.slice(0, -8).split(" took ").at(0);
        return evolvedMap[target] || target;
      }
    }
  }

  return "";
}

async function convertLog() {
  const raw = document.getElementById("inputLog").value.trim();
  if (!raw) return;

  const statusEl = document.getElementById("statusMsg");
  const useApi = document.getElementById("useApiLookup").checked;

  const names = {
    P1: document.getElementById("p1Name").value.trim() || "P1",
    P2: document.getElementById("p2Name").value.trim() || "P2"
  };

  const reversedLines = raw
    .split(/\r?\n/)
    .map(function(l) { return l.trim(); })
    .filter(Boolean)
    .reverse();

  const cleanedLines = cleanRevertedActions(reversedLines);
  const firstPlayer = detectFirstPlayer(cleanedLines);
  let openingActives = detectOpeningActives(cleanedLines, null);

  let cardInfo = { P1: {}, P2: {} };
  if (useApi) {
    statusEl.textContent = "Looking up card types on Pokémon TCG API...";
    cardInfo = await resolveCardInfo(cleanedLines, openingActives);
    openingActives = detectOpeningActives(cleanedLines, cardInfo);
    statusEl.textContent = "Converted with API card types!";
    setTimeout(function() { statusEl.textContent = ""; }, 2500);
  }

  function tagCard(player, cardName) {
    const suffix = (cardInfo[player] && cardInfo[player][cardName]) ? cardInfo[player][cardName].tag : "";
    return cardName + suffix;
  }

  function getCardMeta(player, cardName) {
    return (cardInfo[player] && cardInfo[player][cardName]) ? cardInfo[player][cardName] : null;
  }

  const output = [
    "Setup",
    names[firstPlayer] + " chose heads for the coin flip.",
    names[firstPlayer] + " won the coin toss.",
    names[firstPlayer] + " decided to go first.",
    names.P1 + " drew 7 cards for the opening hand.",
    "- 7 drawn cards.",
    names.P2 + " drew 7 cards for the opening hand.",
    "- 7 drawn cards."
  ];

  let setupCompleted = false;
  let firstTurnStarted = false;
  let inCheckup = false;
  let gameEnded = false;
  let activeTurnPlayer = "";

  const mulligans = { P1: 0, P2: 0 };
  const prizesTaken = { P1: 0, P2: 0 };
  const pokemonInPlay = { P1: 1, P2: 1 };
  const deckCount = { P1: 47, P2: 47 };
  const activePokemon = { P1: openingActives.P1, P2: openingActives.P2 };

  const statusState = {
    P1: { Poisoned: false, Burned: false, Asleep: false, Paralyzed: false, Confused: false },
    P2: { Poisoned: false, Burned: false, Asleep: false, Paralyzed: false, Confused: false }
  };

  let lastAttack = { player: "", name: "" };
  let currentTrainer = "";
  let pendingPromotionFor = "";

  function clearConditions(player) {
    statusState[player] = { Poisoned: false, Burned: false, Asleep: false, Paralyzed: false, Confused: false };
  }

  function hasAnyCondition(player) {
    const s = statusState[player];
    return s.Poisoned || s.Burned || s.Asleep || s.Paralyzed || s.Confused;
  }

  function finishSetup() {
    if (setupCompleted) return;
    setupCompleted = true;

    const diff = mulligans.P1 - mulligans.P2;
    if (diff > 0) {
      const label = diff === 1 ? "1 card" : diff + " cards";
      output.push(names.P2 + " drew " + label + " for " + names.P1 + "'s mulligan.");
      deckCount.P2 = Math.max(0, deckCount.P2 - diff);
    } else if (diff < 0) {
      const count = Math.abs(diff);
      const label = count === 1 ? "1 card" : count + " cards";
      output.push(names.P1 + " drew " + label + " for " + names.P2 + "'s mulligan.");
      deckCount.P1 = Math.max(0, deckCount.P1 - count);
    }

    output.push(names.P1 + " played " + tagCard("P1", openingActives.P1) + " to the Active Spot.");
    output.push(names.P2 + " played " + tagCard("P2", openingActives.P2) + " to the Active Spot.");
  }

  function ensureCheckupHeader() {
    if (inCheckup) return;
    inCheckup = true;
    output.push("");
    output.push("Pokémon Checkup");
  }

  function runPokemonCheckup(endingTurnPlayer) {
    if (!hasAnyCondition("P1") && !hasAnyCondition("P2")) return;

    for (const side of ["P1", "P2"]) {
      const s = statusState[side];
      const monName = names[side] + "'s " + activePokemon[side];

      if (s.Poisoned) {
        ensureCheckupHeader();
        output.push("1 damage counter was placed on " + monName + " for the Special Condition Poisoned.");
      }

      if (s.Burned) {
        ensureCheckupHeader();
        output.push("2 damage counters were placed on " + monName + " for the Special Condition Burned.");
        output.push(names[side] + " flipped a coin for the Special Condition Burned.");
      }

      if (s.Asleep) {
        ensureCheckupHeader();
        output.push(names[side] + " flipped a coin for the Special Condition Asleep.");
      }

      if (s.Paralyzed && side === endingTurnPlayer) {
        ensureCheckupHeader();
        s.Paralyzed = false;
        output.push(monName + " recovered from the Special Condition Paralyzed.");
      }
    }
  }

  for (let i = 0; i < cleanedLines.length; i++) {
    if (gameEnded) break;
    const line = cleanedLines[i];
    const player = getPlayerPrefix(line);
    const body = player ? line.slice(6) : line;

    if (!player && body.includes(" is no longer ")) {
      const parts = body.split(" is no longer ");
      const mon = parts.at(0);
      const cond = parts.at(1);
      const owner = activePokemon.P1 === mon ? "P1" : (activePokemon.P2 === mon ? "P2" : "");
      if (owner && statusState[owner][cond] !== undefined) {
        statusState[owner][cond] = false;
        if (!inCheckup && firstTurnStarted) ensureCheckupHeader();
        output.push(names[owner] + "'s " + mon + " recovered from the Special Condition " + cond + ".");
      }
      continue;
    }

    if (/^Player ([12]) wins/i.test(line)) {
      const winnerNum = line.match(/^Player ([12]) wins/i).at(1);
      const winner = "P" + winnerNum;
      output.push(names[winner] + " wins!");
      gameEnded = true;
      continue;
    }

    if (player && body === "mulligan") {
      mulligans[player]++;
      output.push(names[player] + " took a mulligan.");
      output.push("- Cards revealed from Mulligan " + mulligans[player]);
      output.push(names[player] + " drew 7 cards for the opening hand.");
      output.push("- 7 drawn cards.");
      continue;
    }

    if (player && body === "started a new turn") {
      finishSetup();
      if (firstTurnStarted && !inCheckup) {
        runPokemonCheckup(activeTurnPlayer);
      }
      inCheckup = false;
      firstTurnStarted = true;
      activeTurnPlayer = player;
      currentTrainer = "";
      output.push("");
      output.push(names[player] + "'s Turn");

      if (deckCount[player] <= 0) {
        const opp = player === "P1" ? "P2" : "P1";
        output.push(names[player] + " could not draw a card at the start of their turn.");
        output.push(names[opp] + " wins because " + names[player] + " had no cards left in their deck!");
        gameEnded = true;
        continue;
      }

      deckCount[player]--;
      output.push(names[player] + " drew a card.");
      continue;
    }

    if (player && body.startsWith("played ")) {
      finishSetup();
      const card = body.slice(7);
      const meta = getCardMeta(player, card);
      currentTrainer = "";

      if (card.endsWith("Energy") || (meta && meta.supertype === "Energy")) continue;

      const nextLine = cleanedLines[i + 1] || "";
      if (nextLine.startsWith("[" + player + "]: attached " + card + " to ")) continue;

      if (nextLine.startsWith("[" + player + "]: evolved ") && nextLine.endsWith(" into " + card)) {
        continue;
      }

      if (meta && meta.supertype === "Trainer") {
        if (meta.subtypes.includes("Stadium")) {
          output.push(names[player] + " played " + tagCard(player, card) + " to the Stadium spot.");
        } else {
          currentTrainer = card;
          output.push(names[player] + " played " + tagCard(player, card) + ".");
          if (card === "Judge") {
            deckCount.P1 = Math.max(0, deckCount.P1 - 4);
            deckCount.P2 = Math.max(0, deckCount.P2 - 4);
          } else if (card === "Lillie's Determination") {
            deckCount[player] = Math.max(0, deckCount[player] - 6);
          } else if (card === "Iono" || card === "Professor's Research") {
            deckCount[player] = Math.max(0, deckCount[player] - 7);
          }
        }
      } else {
        pokemonInPlay[player]++;
        output.push(names[player] + " played " + tagCard(player, card) + " to the Bench.");
      }
      continue;
    }

    if (player && body.startsWith("Chosen: ")) {
      const chosenRaw = body.slice(8);
      const nextLine = cleanedLines[i + 1] || "";
      if (nextLine.startsWith("[" + player + "]: Chosen: ") && nextLine.includes(",")) continue;

      const items = chosenRaw.split(",").map(function(s) {
        const trimmed = s.trim();
        if (trimmed.endsWith("Energy") && !trimmed.startsWith("Basic ")) {
          return "Basic " + trimmed;
        }
        return tagCard(player, trimmed);
      });

      deckCount[player] = Math.max(0, deckCount[player] - items.length);

      if (items.length === 1) {
        output.push("- " + names[player] + " drew " + items.at(0) + ".");
      } else {
        output.push("- " + names[player] + " drew " + items.length + " cards.");
        output.push("   • " + items.join(", "));
      }
      output.push("- " + names[player] + " shuffled their deck.");
      continue;
    }

        if (player && body.startsWith("evolved ") && body.includes(" into ")) {
      const parts = body.slice(8).split(" into ");
      const basic = parts.at(0);
      const stage = parts.at(1);
      const loc = activePokemon[player] === basic ? "in the Active Spot" : "on the Bench";
      if (activePokemon[player] === basic) {
        activePokemon[player] = stage;
        clearConditions(player);
      }
      output.push(names[player] + " evolved " + basic + " to " + tagCard(player, stage) + " " + loc + ".");
      continue;
    }

    if (player && body.startsWith("attached ") && body.includes(" to ")) {
      const parts = body.slice(9).split(" to ");
      const item = parts.at(0);
      const target = parts.at(1);
      const meta = getCardMeta(player, item);
      const loc = activePokemon[player] === target ? "in the Active Spot" : "on the Bench";

      if (item.endsWith("Energy") || (meta && meta.supertype === "Energy")) {
        const isBasic = item.startsWith("Basic ") || (meta && meta.subtypes.includes("Basic"));
        const formattedEnergy = isBasic && !item.startsWith("Basic ") ? "Basic " + item : tagCard(player, item);
        const prefix = currentTrainer ? "- " : "";
        output.push(prefix + names[player] + " attached " + formattedEnergy + " to " + target + " " + loc + ".");
      } else {
        output.push(names[player] + " attached " + tagCard(player, item) + " to " + target + " " + loc + ".");
      }
      continue;
    }

    if (player && body.startsWith("activated ") && body.includes(" of ")) {
      const parts = body.slice(10).split(" of ");
      const abilityName = parts.at(0);
      currentTrainer = abilityName;
      output.push(names[player] + "'s " + parts.at(1) + " used " + abilityName + ".");
      if (abilityName === "Run Errand") deckCount[player] = Math.max(0, deckCount[player] - 2);
      if (abilityName === "Teal Dance") deckCount[player] = Math.max(0, deckCount[player] - 1);
      continue;
    }

    if (player && body.startsWith("retreated ") && body.includes(". New active: ")) {
      const parts = body.slice(10).split(". New active: ");
      activePokemon[player] = parts.at(1);
      clearConditions(player);
      output.push(names[player] + " retreated " + parts.at(0) + " to the Bench.");
      output.push("- " + parts.at(1) + " is now in the Active Spot.");
      continue;
    }

    if (!player && body.includes(" was switched with ")) {
      const parts = body.split(" was switched with ");
      const oldMon = parts.at(0);
      const newMon = parts.at(1);
      if (activePokemon.P1 === oldMon) {
        activePokemon.P1 = newMon;
        clearConditions("P1");
      } else if (activePokemon.P2 === oldMon) {
        activePokemon.P2 = newMon;
        clearConditions("P2");
      }
      output.push("- " + newMon + " was switched with " + oldMon + " to become the Active Pokémon.");
      continue;
    }

    if (!player && body.includes(" is now ")) {
      const parts = body.split(" is now ");
      const mon = parts.at(0);
      const status = parts.at(1);
      const owner = activePokemon.P1 === mon ? "P1" : (activePokemon.P2 === mon ? "P2" : "");

      if (owner && statusState[owner][status] !== undefined) {
        if (status === "Asleep" || status === "Paralyzed" || status === "Confused") {
          statusState[owner].Asleep = false;
          statusState[owner].Paralyzed = false;
          statusState[owner].Confused = false;
        }
        statusState[owner][status] = true;
      }
      output.push("- " + mon + " is now " + status + ".");
      continue;
    }

    if (!player && body.startsWith("Put ") && body.includes(" counter(s) on ")) {
      const parts = body.slice(4).split(" counter(s) on ");
      output.push("- Put " + parts.at(0) + " damage counter(s) on " + parts.at(1) + ".");
      continue;
    }

    if (player && body.startsWith("attacked with ")) {
      lastAttack = { player: player, name: body.slice(14) };
      continue;
    }

    if (!player && body.includes(" took ") && body.endsWith(" damages")) {
      const parts = body.slice(0, -8).split(" took ");
      const opp = lastAttack.player === "P1" ? "P2" : "P1";
      const attacker = activePokemon[lastAttack.player] || "Pokémon";
      output.push(names[lastAttack.player] + "'s " + attacker + " used " + lastAttack.name + " on " + names[opp] + "'s " + parts.at(0) + " for " + parts.at(1) + " damage.");
      continue;
    }

    if (!player && body.endsWith(" is KO")) {
      const koMon = body.slice(0, -6);
      let koOwner = "";

      if (activePokemon.P1 === koMon) koOwner = "P1";
      else if (activePokemon.P2 === koMon) koOwner = "P2";
      else koOwner = lastAttack.player === "P1" ? "P2" : "P1";

      const prevLine = cleanedLines[i - 1] || "";
      const isAttackKO = prevLine.endsWith(" damages");
      if (!isAttackKO && !inCheckup && firstTurnStarted) {
        runPokemonCheckup(activeTurnPlayer);
      }

      clearConditions(koOwner);
      pokemonInPlay[koOwner] = Math.max(0, pokemonInPlay[koOwner] - 1);
      pendingPromotionFor = koOwner;
      output.push(names[koOwner] + "'s " + koMon + " was Knocked Out!");
      continue;
    }

    if (player && body.startsWith("took ") && body.endsWith(" prize(s)")) {
      const count = Number(body.slice(5, -9));
      prizesTaken[player] += count;

      const label = count === 1 ? "a Prize card" : count + " Prize cards";
      output.push(names[player] + " took " + label + ".");
      for (let k = 0; k < count; k++) {
        output.push("A card was added to " + names[player] + "'s hand.");
      }

      if (prizesTaken[player] >= 6) {
        output.push(names[player] + " took all Prize cards. " + names[player] + " wins.");
        gameEnded = true;
        pendingPromotionFor = "";
        continue;
      }

      if (pendingPromotionFor && pokemonInPlay[pendingPromotionFor] <= 0) {
        output.push(names[player] + " wins because " + names[pendingPromotionFor] + " had no Pokémon left in play!");
        gameEnded = true;
        pendingPromotionFor = "";
        continue;
      }

      if (pendingPromotionFor) {
        const nextMon = findNextActiveAfterKO(cleanedLines, i, pendingPromotionFor, cardInfo);
        if (nextMon) {
          activePokemon[pendingPromotionFor] = nextMon;
          output.push(names[pendingPromotionFor] + "'s " + nextMon + " is now in the Active Spot.");
        }
        pendingPromotionFor = "";
      }
      continue;
    }
  }

  document.getElementById("outputLog").value = output.join("\n").trim();
}

function copyOutput() {
  const out = document.getElementById("outputLog");
  if (!out.value) return;
  navigator.clipboard.writeText(out.value);
  const statusEl = document.getElementById("statusMsg");
  statusEl.textContent = "Copied to clipboard!";
  setTimeout(function() { statusEl.textContent = ""; }, 2000);
}

function clearApiCache() {
  localStorage.removeItem(API_CACHE_KEY);
  const statusEl = document.getElementById("statusMsg");
  statusEl.textContent = "Card cache cleared!";
  setTimeout(function() { statusEl.textContent = ""; }, 2000);
}

function applySavedTheme() {
  const saved = localStorage.getItem("tcgm_theme");
  const btn = document.getElementById("themeToggle");
  if (saved === "light") {
    document.body.classList.add("light-mode");
    if (btn) btn.textContent = "Dark Mode";
  }
}

function toggleTheme() {
  const isLight = document.body.classList.toggle("light-mode");
  const btn = document.getElementById("themeToggle");
  localStorage.setItem("tcgm_theme", isLight ? "light" : "dark");
  if (btn) btn.textContent = isLight ? "Dark Mode" : "Light Mode";
}

applySavedTheme();

async function pasteInput() {
  const statusEl = document.getElementById("statusMsg");
  try {
    const text = await navigator.clipboard.readText();
    if (!text) {
      statusEl.textContent = "Clipboard is empty.";
      setTimeout(function() { statusEl.textContent = ""; }, 2000);
      return;
    }
    document.getElementById("inputLog").value = text;
    await convertLog();
  } catch (err) {
    statusEl.textContent = "Clipboard access blocked—tap the box and paste manually.";
    setTimeout(function() { statusEl.textContent = ""; }, 3000);
  }
}

document.getElementById("inputLog").addEventListener("paste", function() {
  setTimeout(function() {
    convertLog();
  }, 50);
});


function clearLogs() {
  document.getElementById("inputLog").value = "";
  document.getElementById("outputLog").value = "";
  const statusEl = document.getElementById("statusMsg");
  statusEl.textContent = "Cleared!";
  setTimeout(function() { statusEl.textContent = ""; }, 1500);
}
