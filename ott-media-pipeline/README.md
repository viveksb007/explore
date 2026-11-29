# ott-media-pipeline

How Netflix (and a few other OTT platforms) take in, store, process, and
distribute very large audio/video files, with AWS S3 patterns for building the
same thing yourself.

**Explainer:** [`index.html`](index.html), in three layers:

1. **Mental model**: one pipeline picture, plus size numbers and an upload-time calculator.
2. **Mechanism**: producer delivery (camera originals vs IMF masters), S3-backed
   storage + MezzFS, chunked parallel encoding on Cosmos, terabyte packaging,
   Open Connect fill + steering, then Prime Video / BBC / AWS VOD for comparison.
3. **Build it on AWS**: S3 multipart upload, presigned partner uploads, ranged
   GETs, lifecycle archiving, and the S3 → MediaConvert → CloudFront reference
   architecture.

No build step; open `index.html` directly or via GitHub Pages.

## Key takeaways

- **Two deliveries from producers.** Camera originals (~200 TB/title, up to
  700 TB) are uploaded daily via Netflix's Footage Ingest app / ingest centers,
  with ASC MHL checksums. The finished master is an **IMF** package delivered
  through **Backlot** using **Aspera**.
- **S3 is the warehouse, but not exposed raw.** Netflix's object storage service
  splits and encrypts files into chunks stored in S3. **MezzFS** (FUSE) mounts
  them as local files and streams only the byte ranges read (~25 PB/week).
- **Chunk → parallel encode → assemble.** Encoding is split into chunks (by
  scene/shot) and run as serverless functions on **Cosmos** (Optimus API / Plato
  workflow / Stratum compute). This took a 1080p movie from days to hours.
- **Push, don't pull, to the edge.** Finished streams go to S3, then **Open
  Connect** appliances fill overnight: fill masters pull from S3, then
  peers/tiers copy from each other. The control plane (manifests, steering)
  runs in AWS.

## Sources

Netflix Tech Blog posts were read via Web Archive snapshots because
`netflixtechblog.com` returns HTTP 403 to automated fetches.

Netflix (primary)
- High Quality Video Encoding at Scale (Dec 2015): https://netflixtechblog.com/high-quality-video-encoding-at-scale-d159db052746
  (IMF preferred source; chunked inspection/encoding; days → hours; 100 kbps–16 Mbps ladder)
- MezzFS — Mounting object storage in Netflix's media processing platform: https://netflixtechblog.com/mezzfs-mounting-object-storage-in-netflixs-media-processing-platform-cda01c446ba
  (object store splits+encrypts into S3; files "often several 100s of GB"; ~100M mounts, ~25 PB/week; adaptive buffering 0.5 → 1.1 Gbps; regional caching)
- Netflix Cloud Packaging in the Terabyte Era (Sep 2021): https://netflixtechblog.com/netflix-cloud-packaging-in-the-terabyte-era-d6869b4b84ae
  (virtual assembly; writable MezzFS; 50 → 300 GB/hour; ProRes HQ 220 Mbps)
- The Netflix Cosmos Platform (2021): https://netflixtechblog.com/the-netflix-cosmos-platform-35c14d9351ad
- Rebuilding Netflix Video Processing Pipeline with Microservices (Jan 2024): https://netflixtechblog.com/rebuilding-netflix-video-processing-pipeline-with-microservices-4e5e7ad4a6b1
  (service list VIS/CAS/LGS/VES/VVS/VQS. The original couldn't be fetched;
  checked against secondary summaries and the VES post)
- The Making of VES: the Cosmos Microservice for Netflix Video Encoding (2024): https://netflixtechblog.com/the-making-of-ves-the-cosmos-microservice-for-netflix-video-encoding-946b9b3cd300
  (Optimus/Plato/Stratum, Timestone, DAG with map/reduce, container shaping, 2–4 weeks → ~30 min releases)
- Globalizing Productions with Netflix's Media Production Suite (Mar 2025): https://netflixtechblog.com/globalizing-productions-with-netflixs-media-production-suite-fc3c108c0a22
  (~200 TB OCF/title, up to 700 TB; ingest centers; hybrid infra via Open Connect → AWS; 350+ titles)
- Scaling Camera File Processing at Netflix (Apr 2026): https://netflixtechblog.com/scaling-camera-file-processing-at-netflix-6dab2b1e80be
  (ASC MHL at ingest; FilmLight FLAPI in Docker as Stratum functions; CPU-only, stateless)
- Netflix and Fill (Aug 2016): https://netflixtechblog.com/netflix-and-fill-c43a32b490c0
  (titles deployed to S3; manifest/fill clusters; fill masters; peer → tier → S3 fill; fast-track fills)
- Open Connect Overview (PDF): https://openconnect.netflix.com/Open-Connect-Overview.pdf
  (control plane in AWS; 5-step playback/steering; off-peak fill windows)
- Open Connect fill windows (ISP help): https://openconnect.zendesk.com/hc/en-us/articles/360035618071
- Backlot Delivery Instructions for IMF: https://backlothelp.netflix.com/hc/en-us/articles/115000614752-Backlot-Delivery-Instructions-for-IMF
- Backlot Overview / Delivery page (Aspera "Deliver", Pending Inspection): https://backlothelp.netflix.com/hc/en-us/articles/18843138825747-Backlot-Overview-Delivery-Page
- Netflix Footage Upload FAQ (MHL, Nearline, archive tier >48h): https://backlothelp.netflix.com/hc/en-us/articles/16532962466195-Netflix-Footage-Upload-FAQ
  (now redirects into the studio partner portal; content taken from search snippets)
- Serving Netflix Video at 400Gb/s on FreeBSD (EuroBSDCon 2021): https://papers.freebsd.org/2021/eurobsdcon/gallatin-netflix-freebsd-400gbps/

Encoding background
- Per-title / shot-based encoding history: https://streamingmedia.com/Articles/Columns/The-Producers-View/Announcing-the-Swift-Death-of-Per-Title-Encoding-2015-2019-132484.aspx
- Dynamic Optimizer paper: https://arxiv.org/pdf/1808.03898

Other OTT
- Prime Video, "Scaling up the Prime Video audio/video monitoring service and reducing costs by 90%" (Mar 2023): https://www.primevideotech.com/video-streaming/scaling-up-the-prime-video-audio-video-monitoring-service-and-reducing-costs-by-90
  — coverage: https://thenewstack.io/return-of-the-monolith-amazon-dumps-microservices-for-video-monitoring/
- BBC Video Factory: https://www.computerweekly.com/news/2240219866/Case-study-How-the-BBC-uses-the-cloud-to-process-media-for-iPlayer
  and https://www.computerweekly.com/news/2240233217/BBC-takes-iPlayer-video-production-to-AWS-cloud-to-beat-bottleneck-and-storage-woes
- Disney+ Hotstar: no primary engineering post on its VOD transcoding pipeline
  was found, so it's left out of the explainer.

AWS
- S3 max object size 50 TB (Dec 2025): https://aws.amazon.com/about-aws/whats-new/2025/12/amazon-s3-maximum-object-size-50-tb
- S3 multipart limits (10,000 parts, 5 MiB–5 GiB): https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html
- Video on Demand on AWS: https://docs.aws.amazon.com/solutions/latest/video-on-demand-on-aws/architecture-overview.html
- Mountpoint for Amazon S3: https://aws.amazon.com/s3/features/mountpoint/

## Caveats

- The toy numbers in the calculators (encoder speed, link utilisation) are
  illustrative, not measurements.
- The Layer 3 Go snippets are illustrative excerpts (imports omitted), not a
  tested program.
- The Prime Video row's detail that frames passed between steps through S3 comes
  from the original post as widely quoted; verify against the primary page.
