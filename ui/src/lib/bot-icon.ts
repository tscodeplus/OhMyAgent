import { Waypoints } from 'lucide-react';

/**
 * Icon of the **Bot layer** (the `/bots` board, Settings → Bot, bind menus,
 * Bot cards).
 *
 * Plain `Bot` is the *agent* identity: the assistant avatar in a conversation,
 * the agent selector in the chat input. The Bot layer is the routing layer that
 * binds a channel entry to a bot and dispatches its work, so it gets a routing
 * glyph instead of another robot face — at 14–18px a second robot silhouette
 * reads as the same icon, which defeats the distinction.
 *
 * One constant instead of an import per file: the distinction is a rule, and a
 * rule repeated in six places drifts the first time one of them is edited.
 */
export const BotLayerIcon = Waypoints;
