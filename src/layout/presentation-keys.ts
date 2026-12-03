/**
 * customData keys of composed slides. Their own module: the write pipeline
 * and the layout check read them, and presentation.utils imports the write
 * pipeline.
 */

/**
 * customData flag on a composed slide's decoration (backdrops, soft shapes,
 * card shadows): the layout checks leave it alone.
 */
export const SLIDE_DECOR_KEY = "mcpSlideDecor";

/**
 * customData flag on everything compose_slide drew on a slide: recomposing
 * the slide replaces only that, and keeps what people added to it.
 */
export const SLIDE_CONTENT_KEY = "mcpSlideContent";

/** customData of a composed slide's frame: its layout (section slides are numbered by it). */
export const SLIDE_LAYOUT_KEY = "mcpSlideLayout";

/**
 * customData of a composed slide's frame: its design ({ style, accent,
 * decor }), kept when it is recomposed and taken by the next slide.
 */
export const SLIDE_DESIGN_KEY = "mcpSlideDesign";
