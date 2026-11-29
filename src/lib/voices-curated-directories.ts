/**
 * Curated, publicly listed ActivityPub accounts from:
 * - https://fedi.directory/tag/art/, /tag/photography/, /tag/art-news/
 * - https://fedidevs.com/s/MTUw/ (webcomic artists)
 * - https://fedidevs.com/s/NTc/ (visual artists)
 * - https://fedidevs.com/s/NTU/ (designers)
 * - https://fedidevs.com/s/Njc3/ (Italian illustrators)
 *
 * The Flipboard directory is at https://flipboard.com/directory/, but it
 * cannot be consumed as a public machine-readable API. Its publisher handles
 * below are independently documented by Fedi.Directory. Do not scrape
 * Flipboard, guess handles or treat a pack's creation date as activity.
 *
 * These are NOMINATIONS ONLY. The rolling 45-day PUBLIC publishing gate
 * in voice-activity.server.ts must verify them before any UI can feature them.
 * No private, user-specific or fabricated follower-count data is stored.
 */
import type { Voice } from './voices';

export const directoryCreativeVoices: Voice[] = [
  { id: 'curated-warandpeas', name: 'War and Peas', handle: '@warandpeas@mastodon.social', network: 'Mastodon', topic: 'Comics', bio: 'Independent comic creators publishing illustrated humour.', url: 'https://mastodon.social/@warandpeas', category: 'popular' },
  { id: 'curated-davidrevoy', name: 'David Revoy', handle: '@davidrevoy@framapiaf.org', network: 'Mastodon', topic: 'Comics & illustration', bio: 'Pepper & Carrot webcomic artist working with open-source creative tools.', url: 'https://framapiaf.org/@davidrevoy', category: 'popular' },
  { id: 'curated-ralphruthe', name: 'Ralph Ruthe', handle: '@ralphruthe@troet.cafe', network: 'Mastodon', topic: 'Cartoons & filmmaking', bio: 'Cartoonist, musician and filmmaker.', url: 'https://troet.cafe/@ralphruthe', category: 'popular' },
  { id: 'curated-kenney', name: 'Kenney', handle: '@kenney@mastodon.gamedev.place', network: 'Mastodon', topic: 'Game art', bio: 'Creates public-domain artwork and assets for independent game developers.', url: 'https://mastodon.gamedev.place/@kenney', category: 'popular' },
  { id: 'curated-hidde', name: 'Hidde van der Ploeg', handle: '@hidde@mastodon.design', network: 'Mastodon', topic: 'Product design', bio: 'Independent app developer, icon designer and product designer.', url: 'https://mastodon.design/@hidde', category: 'popular' },
  { id: 'curated-pixelballoon', name: 'Pixel Balloon', handle: '@pixelballoon@livellosegreto.it', network: 'Mastodon', topic: 'Illustration & comics', bio: 'Italian illustration and comics community and publisher.', url: 'https://livellosegreto.it/@pixelballoon', category: 'popular' },
  { id: 'curated-exocomics', name: 'Li Chen / Extra Ordinary Comics', handle: '@exocomics@mastodon.world', network: 'Mastodon', topic: 'Webcomics', bio: 'Illustrator and creator of the Extra Ordinary webcomic.', url: 'https://mastodon.world/@exocomics', category: 'popular' },
  { id: 'curated-chrislewislee', name: 'Chris Lewis Lee', handle: '@chrislewislee@mastodon.gamedev.place', network: 'Mastodon', topic: 'Illustration & game art', bio: 'Freelance illustrator creating detailed colourful fantasy artwork.', url: 'https://mastodon.gamedev.place/@chrislewislee', category: 'popular' },
  { id: 'curated-metin', name: 'Metin Seven', handle: '@metin@graphics.social', network: 'Mastodon', topic: '3D & pixel art', bio: 'Illustrator and 3D designer working with voxel and pixel art.', url: 'https://graphics.social/@metin', category: 'popular' },
  { id: 'curated-lashman', name: 'Lashman', handle: '@lashman@mastodon.social', network: 'Mastodon', topic: 'Music & game art', bio: 'Game and film composer, pixel artist and motion-graphics creator.', url: 'https://mastodon.social/@lashman', category: 'popular' },
  { id: 'curated-sergeaus', name: 'Serge Aus', handle: '@sergeaus@photog.social', network: 'Mastodon', topic: 'Photography', bio: 'Australian landscape and nature photographer.', url: 'https://photog.social/@sergeaus', category: 'popular' },
  { id: 'curated-andreea', name: 'Andreea Dumuta', handle: '@galactixy_illustrations@socel.net', network: 'Mastodon', topic: 'Digital illustration', bio: 'Romanian freelance illustrator creating playful, surreal digital art.', url: 'https://socel.net/@galactixy_illustrations', category: 'popular' },
  { id: 'curated-blender-video', name: 'Blender Videos', handle: '@blender@video.blender.org', network: 'PeerTube', topic: 'Animation & filmmaking', bio: 'Public video channel for Blender, the open-source animation and 3D creation project.', url: 'https://video.blender.org/', category: 'video' },
  // Flipboard federated identities published in Fedi.Directory categories.
  { id: 'curated-flipboard-artnews', name: 'ARTnews', handle: '@ArtNews@flipboard.com', network: 'Flipboard', topic: 'Art journalism', bio: 'Coverage of the art world and visual culture.', url: 'https://flipboard.com/', category: 'writer' },
  { id: 'curated-flipboard-petapixel', name: 'PetaPixel', handle: '@PetaPixel@flipboard.com', network: 'Flipboard', topic: 'Photography journalism', bio: 'Photography news, equipment and visual storytelling.', url: 'https://flipboard.com/', category: 'writer' },
  { id: 'curated-flipboard-monopol', name: 'Monopol', handle: '@monopol_online@flipboard.com', network: 'Flipboard', topic: 'Contemporary art', bio: 'German-language contemporary art and design journalism.', url: 'https://flipboard.com/', category: 'writer' },
];
