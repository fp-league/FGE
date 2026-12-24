# Measuring the site

Two scripts, run together:

    node tools/perf/serve.cjs &      # serves the repo the way Pages does
    node tools/perf/measure.cjs      # drives it as a throttled phone

`serve.cjs` exists because `http-server` sends CSS and JS uncompressed.
GitHub Pages gzips them, so without it the numbers count 131k of stylesheet
that no real visitor ever downloads — and any "optimisation" aimed at that
figure is aimed at nothing. It gzips text, leaves images alone.

`measure.cjs` emulates an iPhone 13 on 1.6 Mbps with a 4x CPU slowdown —
a mid-range phone on a bad connection, which is most of the grid — and
stubs the JSONBin feed so the figures are the site's own, not the API's.
It reports first paint, largest paint, and transferred bytes by type.

## Baseline — 24 Dec 2026

Taken before the V4 work, on the commit that added these scripts.

    first paint        336ms
    largest paint     1580ms
    DOM ready          987ms
    total transferred  142k   (image 39k, script 47k, css 30k, doc 10k, feed 17k)

The run before that measured 212k, with 109k of it images. The whole
difference was the hero car: its `sizes` told the browser the honest layout
figure, 118vw, so a 3x phone pulled the full 1440w file at 69k for an image
painted at 14% opacity behind the headline. It was both the largest paint on
the page and the least visible thing on it. Mobile now claims 240px, which
lands every phone on the 720w file the intro already fetched.

## After the V4 speed pass — 24 Dec 2026

    first paint        332ms
    largest paint     1304ms
    DOM ready         1203ms
    total transferred  138k   (image 28k, script 51k, css 31k, doc 10k, feed 17k)

Script and stylesheet are larger than the baseline because V4 added to them.
Images are 11k smaller: the GT3, GT4 and FGE logos were 320px wide and are
painted at most 185px, even on a 3x phone.

The number this pass was really about does not appear above, because
`measure.cjs` answers the feed instantly and a real API does not. With 300ms
of latency in front of it:

                        before    after
    league record in    1368ms     523ms

The record is what every page is built from — the standings, the next race,
the leader in the hero. It used to be requested from `init()`, which runs
only after app.js has downloaded and parsed, so the request did not leave
until the page had been painted and sitting empty for a second. It now goes
out of the document head, in flight with the first paint.

Content does not appear 845ms sooner, and it would be dishonest to claim it:
the page still waits for app.js, so what actually lands sooner is about
190ms. What changed is which thing is the long pole. The feed is off the
critical path now, so a slow API no longer delays the page — and app.js, at
43k gzipped, is what to look at next.
