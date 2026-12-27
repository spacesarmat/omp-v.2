// LIVE Ulov v2.0 response capture (2026-12-28 probe, GET /api/v2.0/indexers/all/results?query=the,
// 1035 Results server-side at capture time), trimmed to 4 records:
// records 0-1 share one Title (duplicate-title group -> smoke F2 id collision),
// records 2-3 have distinct titles. Verbatim shape incl. MagnetUri/PublishDate/
// Tracker + numeric Size (smoke F1). Test fixture only: never assert live counts.
export const ULOV_LIVE_RESULTS: unknown[] = [
  {
    "Category": [
      2000
    ],
    "CategoryDesc": "Movies",
    "Details": "https://bitru.org/details.php?id=714458",
    "MagnetUri": "magnet:?xt=urn:btih:14ea1f8a78fd5f357a7647b23dbe0c42ff8bab01&dn=The.300.Spartans.1962.x264.BDRip.%281080p%29.mkv&tr=http%3A%2F%2Fopen.tracker.cl%3A1337%2Fannounce&tr=http%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=http%3A%2F%2Ftracker.qu.ax%3A6969%2Fannounce&tr=http%3A%2F%2Ftracker.renfei.net%3A8080%2Fannounce&tr=http%3A%2F%2Ftracker.waaa.moe%3A6969%2Fannounce&tr=udp%3A%2F%2Fexodus.desync.com%3A6969%2Fannounce&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce&tr=udp%3A%2F%2Fopen.demonii.com%3A1337%2Fannounce&tr=udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce",
    "Peers": 1,
    "PublishDate": "2026-04-14T17:55:47Z",
    "Seeders": 2,
    "Size": 8922794557,
    "Title": "300 спартанцев / The 300 Spartans (1962) BDRip 1080p | AVC @ Мосфильм",
    "Tracker": "bitru",
    "ffprobe": null,
    "info": {
      "name": "300 спартанцев",
      "originalname": "The 300 Spartans",
      "quality": 1080,
      "relased": 1962,
      "seasons": null,
      "sizeName": "8.31 ГБ",
      "types": [
        "movie"
      ],
      "videotype": "sdr",
      "voices": null
    },
    "languages": [
      "rus"
    ]
  },
  {
    "Category": [
      2000
    ],
    "CategoryDesc": "Movies",
    "Details": "https://bitru.org/details.php?id=669412",
    "MagnetUri": "magnet:?xt=urn:btih:6c77505ec5e8d0b775e8c2c89ccbf5756667656b&dn=300+%D1%81%D0%BF%D0%B0%D1%80%D1%82%D0%B0%D0%BD%D1%86%D0%B5%D0%B2.1962.BDRip.1080p.mkv&tr=http%3A%2F%2Fh4.trakx.nibba.trade%3A80%2Fannounce&tr=http%3A%2F%2Fopen.tracker.cl%3A1337%2Fannounce&tr=http%3A%2F%2Ftracker.grepler.com%3A6969%2Fannounce&tr=http%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=http%3A%2F%2Ftracker.qu.ax%3A6969%2Fannounce&tr=http%3A%2F%2Ftracker.renfei.net%3A8080%2Fannounce&tr=http%3A%2F%2Ftracker.waaa.moe%3A6969%2Fannounce&tr=udp%3A%2F%2Fexodus.desync.com%3A6969%2Fannounce&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce&tr=udp%3A%2F%2Fopen.demonii.com%3A1337%2Fannounce&tr=udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce&tr=udp%3A%2F%2Fopentor.net%3A6969&tr=udp%3A%2F%2Ftracker.bitsearch.to%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.dler.com%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=http%3A%2F%2Fretracker.local%2Fannounce",
    "Peers": 1,
    "PublishDate": "2025-07-05T14:02:36Z",
    "Seeders": 1,
    "Size": 14345190768,
    "Title": "300 спартанцев / The 300 Spartans (1962) BDRip 1080p | AVC @ Мосфильм",
    "Tracker": "bitru, rutor",
    "ffprobe": null,
    "info": {
      "name": "300 спартанцев",
      "originalname": "The 300 Spartans",
      "quality": 1080,
      "relased": 1962,
      "seasons": null,
      "sizeName": "13.36 ГБ",
      "types": [
        "movie"
      ],
      "videotype": "sdr",
      "voices": [
        "Дубляж"
      ]
    },
    "languages": [
      "rus"
    ]
  },
  {
    "Category": [
      2000
    ],
    "CategoryDesc": "Movies",
    "Details": "https://bitru.org/details.php?id=747528",
    "MagnetUri": "magnet:?xt=urn:btih:c4a5b8d8d193bc8d83ea3ec9555acfb165000e22&dn=The+12+Dates+Of+Christmas+2026+AMZN+WEB-DL+1080p+Rus.mkv&tr=http%3A%2F%2Fbt2.t-ru.org%2Fann&tr=http%3A%2F%2Fbt3.t-ru.org%2Fann&tr=http%3A%2F%2Fopen.tracker.cl%3A1337%2Fannounce&tr=http%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=http%3A%2F%2Ftracker.qu.ax%3A6969%2Fannounce&tr=http%3A%2F%2Ftracker.renfei.net%3A8080%2Fannounce&tr=http%3A%2F%2Ftracker.waaa.moe%3A6969%2Fannounce&tr=https%3A%2F%2Ftracker.bt4g.com%3A443%2Fannounce&tr=https%3A%2F%2Ftracker.onetracker.net%3A443%2Fannounce&tr=https%3A%2F%2Ftracker.pmman.tech%3A443%2Fannounce&tr=udp%3A%2F%2Fexodus.desync.com%3A6969%2Fannounce&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce&tr=udp%3A%2F%2Fopen.demonii.com%3A1337%2Fannounce&tr=udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce&tr=udp%3A%2F%2Fopentor.net%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.qu.ax%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce",
    "Peers": 12,
    "PublishDate": "2026-12-24T17:32:59Z",
    "Seeders": 27,
    "Size": 5454608465,
    "Title": "Двенадцать рождественских свиданий / The 12 Dates of Christmas (2026) WEB-DL 1080p | AVC @ MUZOBOZ",
    "Tracker": "bitru",
    "ffprobe": null,
    "info": {
      "name": "Двенадцать рождественских свиданий",
      "originalname": "The 12 Dates of Christmas",
      "quality": 1080,
      "relased": 2026,
      "seasons": null,
      "sizeName": "5.08 ГБ",
      "types": [
        "movie"
      ],
      "videotype": "sdr",
      "voices": [
        "MUZOBOZ"
      ]
    },
    "languages": [
      "rus"
    ]
  },
  {
    "Category": [
      2000
    ],
    "CategoryDesc": "Movies",
    "Details": "https://bitru.org/details.php?id=743039",
    "MagnetUri": "magnet:?xt=urn:btih:1427448025c1b5b15a4c7212a1b7675925ab2350&dn=The.Addams.Family.1991.LostFilm.avi&tr=http%3A%2F%2Fh4.trakx.nibba.trade%3A80%2Fannounce&tr=http%3A%2F%2Fopen.tracker.cl%3A1337%2Fannounce&tr=http%3A%2F%2Ftracker.grepler.com%3A6969%2Fannounce&tr=http%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=http%3A%2F%2Ftracker.qu.ax%3A6969%2Fannounce&tr=http%3A%2F%2Ftracker.renfei.net%3A8080%2Fannounce&tr=http%3A%2F%2Ftracker.waaa.moe%3A6969%2Fannounce&tr=udp%3A%2F%2Fexodus.desync.com%3A6969%2Fannounce&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce&tr=udp%3A%2F%2Fopen.demonii.com%3A1337%2Fannounce&tr=udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce&tr=udp%3A%2F%2Fopentor.net%3A6969&tr=udp%3A%2F%2Ftracker.bitsearch.to%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.dler.com%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A80%2Fannounce&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=http%3A%2F%2Fretracker.local%2Fannounce",
    "Peers": 4,
    "PublishDate": "2026-11-20T18:54:21Z",
    "Seeders": 4,
    "Size": 1567663063,
    "Title": "Семейка Аддамс / The Addams Family (1991) HDRip @ LostFilm",
    "Tracker": "bitru, rutor",
    "ffprobe": null,
    "info": {
      "name": "Семейка Аддамс",
      "originalname": "The Addams Family",
      "quality": 480,
      "relased": 1991,
      "seasons": null,
      "sizeName": "1.46 ГБ",
      "types": [
        "movie"
      ],
      "videotype": "sdr",
      "voices": [
        "LostFilm"
      ]
    },
    "languages": [
      "rus"
    ]
  }
];
