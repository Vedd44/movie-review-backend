const { buildQueryExpansion } = require("./queryExpansion");
const { isThrillerDocumentaryRequest } = require("./recommendationContract");
const { getMildScareProfile } = require("./mildScareProfile");

const compact = (value = "") => String(value || "").replace(/\s+/g, " ").trim();
const lower = (value = "") => compact(value).toLowerCase();
const uniqueStrings = (values = []) => [...new Set((Array.isArray(values) ? values : []).map((value) => compact(value)).filter(Boolean))];
const escapeRegex = (value = "") => String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const FAMILY_DISCOVER_GENRES = [16, 10751, 35, 12, 14, 10402];
const SWEEPING_EPIC_GENRES = [18, 36, 10749, 12];
const RABBIT_DEBUG_TITLES = [
  { key: "peter_rabbit", match: (title = "") => /^peter rabbit(?!\s*2)/i.test(String(title || "").trim()) },
  { key: "peter_rabbit_2", match: (title = "") => /^peter rabbit 2/i.test(String(title || "").trim()) },
  { key: "hop", match: (title = "") => /^hop$/i.test(String(title || "").trim()) },
];
const GENERIC_MOVIE_QUERY_TERMS = new Set([
  "toddler",
  "preschool",
  "young kids",
  "family",
  "gentle",
  "bright",
  "playful",
  "simple",
  "low peril",
  "family friendly",
  "accessible",
]);

const getTextTermScore = (textValue = "", terms = []) => {
  const normalizedText = lower(textValue);

  return uniqueStrings(terms).reduce((score, term) => {
    const normalizedTerm = lower(term);

    if (!normalizedTerm) {
      return score;
    }

    if (normalizedText === normalizedTerm) {
      return score + 120;
    }

    if (new RegExp(`\\b${escapeRegex(normalizedTerm)}\\b`, "i").test(normalizedText)) {
      return score + (normalizedTerm.includes(" ") ? 34 : 18);
    }

    if (normalizedText.includes(normalizedTerm)) {
      return score + 10;
    }

    return score;
  }, 0);
};

const findExactTitleMatch = (results = [], title = "") => {
  const normalizedTitle = lower(title);
  return (Array.isArray(results) ? results : []).find((movie) => lower(movie?.title) === normalizedTitle) || null;
};

const buildRabbitPresenceMap = (movies = []) =>
  RABBIT_DEBUG_TITLES.reduce((acc, entry) => {
    const matchedMovie = (Array.isArray(movies) ? movies : []).find((movie) => entry.match(movie?.title));
    acc[entry.key] = matchedMovie
      ? {
          present: true,
          id: matchedMovie.id || null,
          title: matchedMovie.title || null,
        }
      : { present: false };
    return acc;
  }, {});

const buildRecommendationRetrievalPlan = (intent = {}) => {
  const softPreferences = Array.isArray(intent.soft_preferences)
    ? intent.soft_preferences
    : Array.isArray(intent.soft_preferences?.preference_signals)
      ? intent.soft_preferences.preference_signals
      : [];
  const historicalSweepBias = softPreferences.some((signal) => ["historical_sweep", "nature_scale"].includes(signal));
  // Lower scare tolerance does not imply children or a family-night request.
  // Keep content_safety for selection; only explicit audience context should
  // introduce the family-only retrieval genres, rating cap and score bias.
  const familySafeBias = Boolean(intent.guardrails?.child_family_safe)
    || ["toddler", "preschool", "young_kids", "older_kids", "tweens", "broad_family"].includes(intent.audience_age);
  const queryExpansion = intent.query_expansion || buildQueryExpansion({
    prompt: intent.raw_prompt,
    audienceAge: intent.audience_age,
    subjectEntities: intent.subject_entities,
    tonePreferences: intent.tone_preferences,
    softPreferences: intent.soft_preferences,
  });

  return {
    prompt: intent.raw_prompt || "",
    subject_entities: Array.isArray(intent.subject_entities) ? intent.subject_entities : [],
    movie_query_terms: uniqueStrings([
      ...queryExpansion.title_hints,
      ...queryExpansion.entity_aliases,
      ...queryExpansion.entity_keyword_terms,
      ...(historicalSweepBias ? ["historical romance", "frontier epic", "period drama"] : []),
    ]).filter((term) => !GENERIC_MOVIE_QUERY_TERMS.has(lower(term))).slice(0, 8),
    search_terms: uniqueStrings([
      ...queryExpansion.title_hints,
      ...queryExpansion.entity_aliases,
      ...queryExpansion.search_terms,
    ]).slice(0, 10),
    keyword_terms: uniqueStrings(queryExpansion.keyword_terms).slice(0, 10),
    title_hints: uniqueStrings(queryExpansion.title_hints).slice(0, 6),
    discover_genre_ids: uniqueStrings([
      ...(Array.isArray(intent.soft_preferences?.boost_genre_ids) ? intent.soft_preferences.boost_genre_ids : []),
      ...(Array.isArray(intent.preferred_genre_ids) ? intent.preferred_genre_ids : []),
      ...(familySafeBias ? FAMILY_DISCOVER_GENRES : []),
      ...(historicalSweepBias ? SWEEPING_EPIC_GENRES : []),
    ]).map((value) => Number(value)).filter(Boolean),
    family_safe_bias: familySafeBias,
    historical_sweep_bias: historicalSweepBias,
    lesser_known: softPreferences.includes("lesser_known"),
    keyword_only_mode: Boolean(intent.subject_entities?.length),
    mild_scare_profile: getMildScareProfile(intent.raw_prompt),
  };
};

const buildRecommendationStructuredScore = (movie = {}, plan = {}, matchReasons = []) => {
  const searchableText = [movie.overview, movie.tagline].filter(Boolean).join(" ");
  let score = 0;
  const genreIds = Array.isArray(movie.genre_ids) ? movie.genre_ids : [];

  const titleHintScore = getTextTermScore(movie.title, plan.title_hints || []);
  const subjectScore = getTextTermScore(searchableText, plan.keyword_terms || []);
  const searchTermScore = getTextTermScore(searchableText, plan.search_terms || []);

  score += titleHintScore * 1.3;
  score += subjectScore;
  score += Math.round(searchTermScore * 0.45);
  score += Math.min(Number(movie.popularity || 0), 120) / 5;
  score += Math.min(Number(movie.vote_count || 0), 400) / 20;
  // Preserve a small representative set from the request-specific probes
  // through metadata/shortlist truncation. This is retrieval relevance only;
  // the semantic decision must still validate intensity and the whole request.
  if (matchReasons.some(reason => reason.startsWith("Targeted theme retrieval:"))) score += 24;
  if (plan.mild_scare_profile?.active && matchReasons.some(reason => reason.startsWith("Mild-scare retrieval:"))) score += 24;

  if (plan.lesser_known && Number(movie.vote_count) >= 50 && Number(movie.vote_count) <= 1500 && Number(movie.vote_average) >= 6.5) {
    // A less-familiar match must survive the admission threshold that otherwise
    // uses popularity/vote volume as its only signal for a broad request.
    score += 28;
  }

  if (plan.family_safe_bias) {
    if (genreIds.some((genreId) => FAMILY_DISCOVER_GENRES.includes(genreId))) {
      score += 18;
    } else {
      score -= 26;
    }
  }

  return Math.round(score);
};

const resolveExpandedRecommendationCandidates = async ({
  intent = {},
  fetchTmdb,
  fetchStructuredMoviesByIds,
  normalizeStructuredCandidate,
  debugCollector = null,
} = {}) => {
  const plan = buildRecommendationRetrievalPlan(intent);
  const candidateMap = new Map();

  const rememberCandidate = (movie = {}, metadata = {}) => {
    if (!movie?.id) {
      return;
    }

    const existing = candidateMap.get(movie.id) || normalizeStructuredCandidate(movie, {
      source_type: "semantic_prompt_search",
      source_endpoint: metadata.source_endpoint || "/search/movie",
    });
    candidateMap.set(
      movie.id,
      normalizeStructuredCandidate(
        {
          ...existing,
          structured_match_reasons: uniqueStrings([
            ...(existing.structured_match_reasons || []),
            ...(metadata.match_reasons || []),
          ]),
        },
        {
          source_type: "semantic_prompt_search",
          source_endpoint: metadata.source_endpoint || existing.source_endpoint || "/search/movie",
        }
      )
    );
  };

  const noteStage = (label, movies = []) => {
    if (typeof debugCollector !== "function") {
      return;
    }

    debugCollector({
      label,
      total: Array.isArray(movies) ? movies.length : 0,
      sample_titles: (Array.isArray(movies) ? movies : []).slice(0, 12).map((movie) => movie?.title).filter(Boolean),
      rabbit_presence: buildRabbitPresenceMap(movies),
    });
  };

  for (const term of plan.movie_query_terms) {
    try {
      const payload = await fetchTmdb("/search/movie", { query: term, include_adult: "false", page: 1 });
      noteStage(`search_movie:${term}`, payload.results || []);
      (payload.results || []).slice(0, 10).forEach((movie) => {
        rememberCandidate(movie, {
          source_endpoint: "/search/movie",
          match_reasons: [`Expanded prompt search matched "${term}".`],
        });
      });
    } catch (error) {
      console.error("Error fetching expanded recommendation search candidates:", error.response?.data || error.message);
    }
  }

  for (const hint of plan.title_hints || []) {
    try {
      const payload = await fetchTmdb("/search/movie", { query: hint, include_adult: "false", page: 1 });
      noteStage(`exact_title_hint_search:${hint}`, payload.results || []);
      const exactMatch = findExactTitleMatch(payload.results || [], hint);
      if (exactMatch) {
        rememberCandidate(exactMatch, {
          source_endpoint: "/search/movie",
          match_reasons: [`Exact title hint matched "${hint}".`],
        });
      }
    } catch (error) {
      console.error("Error fetching exact title-hint recommendation candidates:", error.response?.data || error.message);
    }
  }

  for (const term of plan.keyword_terms) {
    try {
      const payload = await fetchTmdb("/search/keyword", { query: term, page: 1 });
      for (const keyword of (payload.results || []).slice(0, 4)) {
        if (!keyword?.id) {
          continue;
        }

        const discoverParams = {
          with_keywords: keyword.id,
          sort_by: "popularity.desc",
          include_adult: "false",
          page: 1,
        };

        if (plan.family_safe_bias) {
          discoverParams.with_genres = FAMILY_DISCOVER_GENRES.join("|");
          discoverParams.certification_country = "US";
          discoverParams["certification.lte"] = "PG";
        }

        const discoverPayload = await fetchTmdb("/discover/movie", discoverParams);
        noteStage(`discover_keyword:${keyword.name}`, discoverPayload.results || []);
        (discoverPayload.results || []).slice(0, 12).forEach((movie) => {
          rememberCandidate(movie, {
            source_endpoint: "/discover/movie",
            match_reasons: [`TMDB keyword matched "${keyword.name}".`],
          });
        });
      }
    } catch (error) {
      console.error("Error fetching expanded recommendation keyword candidates:", error.response?.data || error.message);
    }
  }

  if (plan.family_safe_bias) {
    try {
      const payload = await fetchTmdb("/discover/movie", {
        with_genres: FAMILY_DISCOVER_GENRES.join("|"),
        certification_country: "US",
        "certification.lte": "PG",
        sort_by: "popularity.desc",
        include_adult: "false",
        page: 1,
      });
      noteStage("family_safe_discover", payload.results || []);
      (payload.results || []).slice(0, 18).forEach((movie) => {
        rememberCandidate(movie, {
          source_endpoint: "/discover/movie",
          match_reasons: ["Family-safe discover pool matched the request context."],
        });
      });
    } catch (error) {
      console.error("Error fetching family-safe recommendation candidates:", error.response?.data || error.message);
    }
  }

  if (plan.historical_sweep_bias) {
    try {
      const payload = await fetchTmdb("/discover/movie", {
        with_genres: SWEEPING_EPIC_GENRES.join("|"),
        sort_by: "vote_average.desc",
        "vote_count.gte": 150,
        include_adult: "false",
        page: 1,
      });
      noteStage("historical_sweep_discover", payload.results || []);
      (payload.results || []).slice(0, 18).forEach((movie) => {
        rememberCandidate(movie, {
          source_endpoint: "/discover/movie",
          match_reasons: ["Historical-sweep discover pool matched the request context."],
        });
      });
    } catch (error) {
      console.error("Error fetching historical-sweep recommendation candidates:", error.response?.data || error.message);
    }
  }

  // Retrieve across the catalog, not only this week's popular releases.
  // The two orderings balance established films with less overexposed options.
  const hard = intent.hard_filters || {};
  const minYear=Math.max(hard.min_release_year || 0,hard.time_constraint?.range?.min_year || 0);
  const maxYear=Math.min(hard.max_release_year || Infinity,hard.time_constraint?.range?.max_year || Infinity);
  const requestedGenres = hard.required_genre_ids?.length ? hard.required_genre_ids : plan.discover_genre_ids;
  const broadParams = {
    include_adult: "false", "vote_count.gte": plan.lesser_known ? 50 : 250,
    // Explicit discovery asks need a credible less-familiar catalogue slice.
    // This changes the same bounded queries, not eligibility in the full pool.
    ...(plan.lesser_known ? { "vote_count.lte": 1500, "vote_average.gte": 6.5 } : {}),
    "primary_release_date.lte": new Date().toISOString().slice(0, 10),
    ...(requestedGenres.length ? { with_genres: requestedGenres.join(!hard.required_genre_ids?.length || hard.genre_match === "any" ? "|" : ",") } : {}),
    ...(hard.exclude_genre_ids?.length ? { without_genres: hard.exclude_genre_ids.join(",") } : {}),
    ...(hard.max_runtime_minutes ? { "with_runtime.lte": hard.max_runtime_minutes } : {}),
    ...(hard.min_runtime_minutes ? { "with_runtime.gte": hard.min_runtime_minutes } : {}),
    ...(minYear ? {"primary_release_date.gte":`${minYear}-01-01`} : {}),
    ...(Number.isFinite(maxYear) ? {"primary_release_date.lte":`${maxYear}-12-31`} : {}),
  };
  // Popularity is already represented by the feed pool. General viewing needs
  // a complementary, well-supported middle-familiarity slice, not another copy
  // of current hits. Explicit family retrieval keeps its established plan.
  let catalogVariants = [
    { sort_by: "vote_average.desc" },
    { sort_by: "vote_count.desc" },
    plan.family_safe_bias || plan.lesser_known
      ? { sort_by: "popularity.desc" }
      : { sort_by: "vote_average.desc", "vote_count.gte": 1000, "vote_count.lte": 10000 },
  ];
  if (isThrillerDocumentaryRequest(plan.prompt) && requestedGenres.includes(99) && !plan.family_safe_bias) {
    // Keep the three-call budget. Include nonfiction beyond dual-tagged films;
    // crime and thriller tags select promising pools, not tone verification.
    const documentaryGenres = requestedGenres.join(",");
    const targetedGenres = id => [...new Set([...requestedGenres, id])].join(",");
    catalogVariants = [
      { sort_by: "vote_count.desc", with_genres: targetedGenres(53), "vote_count.gte": 30 },
      { sort_by: "vote_count.desc", with_genres: targetedGenres(80), "vote_count.gte": 75 },
      { sort_by: "vote_count.desc", with_genres: documentaryGenres },
    ].filter(variant => !String(variant.with_genres).split(",").some(id => (hard.exclude_genre_ids || []).includes(Number(id))));
  }
  const mildScareCatalog = plan.mild_scare_profile.active && !plan.family_safe_bias;
  let mildScareKeyword = null;
  if (mildScareCatalog) {
    // Spend the existing three-call catalogue budget on one exact taxonomy
    // lookup and two complementary probes, not three broad genre OR lists.
    try {
      const term = plan.mild_scare_profile.keywordTerm;
      const keywords = await fetchTmdb("/search/keyword", { query: term, page: 1 });
      mildScareKeyword = (keywords.results || []).find(keyword => Number(keyword.id) > 0 && lower(keyword.name) === term) || null;
    } catch (error) {
      // An unavailable/ambiguous taxonomy lookup falls back within the same
      // budget. It never triggers more keyword requests or relaxes filters.
      console.error("Error resolving mild-scare keyword:", error.message);
    }
    const excluded = new Set(hard.exclude_genre_ids || []);
    const complementaryGenres = excluded.has(27) ? [14, 35] : [27, 35];
    const canUseComplement = !hard.required_genre_ids?.length && !complementaryGenres.some(id => excluded.has(id));
    catalogVariants = [
      { sort_by: "vote_count.desc", ...(mildScareKeyword ? { with_keywords: mildScareKeyword.id } : {}) },
      { sort_by: "vote_count.desc", ...(canUseComplement ? { with_genres: complementaryGenres.join(",") } : {}) },
    ];
  }
  // Narrow opt-in catalogue enrichment. Never marks a candidate as validated
  // or plot-discovered: downstream constraints and model evidence still apply.
  const targetedIds = [];
  const targetedMovies = [];

  const targetedProbe = (async () => {
  if (process.env.REELBOT_TARGETED_THEME_RETRIEVAL === "true"
      && /\bpolitical\s+thrillers?\b/i.test(plan.prompt)
      && !/\b(?:no|not|without|avoid|exclude)\s+(?:any\s+)?political\s+thrillers?\b/i.test(plan.prompt)
      && !plan.family_safe_bias) {
    try {
      const taxonomy = await fetchTmdb("/search/keyword", { query: "political thriller", page: 1 });
      const exact = (taxonomy.results || []).find(item => Number(item.id) > 0 && lower(item.name) === "political thriller");
      if (exact) {
        const payload = await fetchTmdb("/discover/movie", {
          ...broadParams, with_keywords: exact.id, sort_by: "vote_count.desc", page: 1,
        });
        for (const movie of (payload.results || []).slice(0, 6)) {
          if (!movie?.id) continue;
          targetedIds.push(movie.id);
          targetedMovies.push(movie);
        }
      }
    } catch (error) {
      // Fail open to existing retrieval, not to a relaxed recommendation.
      console.error("Targeted theme retrieval unavailable:", error.message);
    }
  }
  })();
  const catalogResponses = await Promise.allSettled(catalogVariants.map(variant =>
    fetchTmdb("/discover/movie", { ...broadParams, ...variant, page: 1 })
  ));
  catalogResponses.forEach((response, probeIndex) => {
    if (response.status !== "fulfilled") return;
    const targeted = mildScareCatalog && (probeIndex === 0 ? Boolean(mildScareKeyword) : catalogVariants[probeIndex].with_genres !== undefined);
    (response.value.results || []).forEach((movie, index) => rememberCandidate(movie, {
      source_endpoint: "/discover/movie",
      match_reasons: targeted && index < 6 ? [`Mild-scare retrieval: ${probeIndex === 0 ? `exact ${mildScareKeyword.name} keyword` : "comedy and spooky-genre overlap"}; intensity and audience fit still require validation.`] : [],
    }));
  });

  const detailBudget = candidateMap.size;
  await targetedProbe;
  for (const movie of targetedMovies) rememberCandidate(movie, { source_endpoint: "/discover/movie", match_reasons: [
    "Targeted theme retrieval: exact political thriller taxonomy; full request still requires validation.",
  ] });
  // Targeted identities displace the broad tail; an empty/short broad pool
  // receives at most six identities. Metadata expansion remains bounded.
  const detailIds = targetedIds.length
    ? [...new Set([...targetedIds, ...candidateMap.keys()])].slice(0, Math.max(6, detailBudget))
    : Array.from(candidateMap.keys());
  const detailedCandidates = await fetchStructuredMoviesByIds(detailIds, {
    source_type: "semantic_prompt_search",
    source_endpoint: "/discover/movie",
  });
  noteStage("semantic_detailed_candidates", detailedCandidates);

  return detailedCandidates
    .map((movie) => {
      const merged = normalizeStructuredCandidate({
        ...movie,
        structured_match_reasons: uniqueStrings([
          ...(movie.structured_match_reasons || []),
          ...((candidateMap.get(movie.id)?.structured_match_reasons) || []),
        ]),
      });
      return normalizeStructuredCandidate(merged, {
        structured_match_score: buildRecommendationStructuredScore(merged, plan, merged.structured_match_reasons || []),
        structured_match_reasons: merged.structured_match_reasons,
      });
    })
    .filter((movie) => movie.structured_match_score >= (plan.keyword_only_mode ? 24 : 18))
    .sort((left, right) => right.structured_match_score - left.structured_match_score)
    .slice(0, 40);
};

module.exports = {
  buildRecommendationRetrievalPlan,
  resolveExpandedRecommendationCandidates,
};
