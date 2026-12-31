// Import blog images
import image1 from "../assets/blog/1.jpg";
import image2 from "../assets/blog/2.jpg";
import image3 from "../assets/blog/3.jpg";
import image4 from "../assets/blog/4.jpg";
import image5 from "../assets/blog/5.jpg";
import image6 from "../assets/blog/6.jpg";
import image7 from "../assets/blog/7.jpg";
import image8 from "../assets/blog/8.png";
import image9 from "../assets/blog/9.png";
import image10 from "../assets/blog/10.jpg";
import image11 from "../assets/blog/11.jpg";
import image12 from "../assets/blog/12.jpg";
import image13 from "../assets/blog/13.jpg";
import image14 from "../assets/blog/14.jpg";
import image15 from "../assets/blog/15.jpg";
import image16 from "../assets/blog/16.jpg";
import image17 from "../assets/blog/17.jpg";
import image18 from "../assets/blog/18.jpg";
import image19 from "../assets/blog/19.jpg";
import image20 from "../assets/blog/20.jpg";
import image21 from "../assets/blog/21.jpg";
import image22 from "../assets/blog/22.jpg";
import image23 from "../assets/blog/23.jpg";
import image24 from "../assets/blog/24.jpg";
import image25 from "../assets/blog/25.jpg";
import image26 from "../assets/blog/26.jpg";
import image27 from "../assets/blog/27.jpg";
import image28 from "../assets/blog/28.jpg";
import image29 from "../assets/blog/29.jpg";
import image30 from "../assets/blog/30.jpg";
import image31 from "../assets/blog/31.jpg";
import image32 from "../assets/blog/32.jpg";
import image33 from "../assets/blog/33.jpg";
import image34 from "../assets/blog/34.jpg";
import image35 from "../assets/blog/35.jpg";
import image36 from "../assets/blog/36.jpg";
import image37 from "../assets/blog/37.jpg";
import image38 from "../assets/blog/38.jpg";
import image39 from "../assets/blog/39.jpg";
import image40 from "../assets/blog/40.jpg";
import image41 from "../assets/blog/41.jpg";
import image42 from "../assets/blog/42.jpg";
import image43 from "../assets/blog/43.jpg";
import image44 from "../assets/blog/44.jpg";
import image45 from "../assets/blog/45.jpg";
import image46 from "../assets/blog/46.jpg";
import image47 from "../assets/blog/47.jpg";
import image48 from "../assets/blog/48.jpg";
import image49 from "../assets/blog/49.jpg";
import image50 from "../assets/blog/50.jpg";
import image51 from "../assets/blog/51.jpg";
import image52 from "../assets/blog/52.jpg";
import image53 from "../assets/blog/53.jpg";
import image54 from "../assets/blog/54.jpg";
import image55 from "../assets/blog/55.jpg";
import image56 from "../assets/blog/56.jpg";
import image57 from "../assets/blog/57.jpg";
import image58 from "../assets/blog/58.jpg";
import image59 from "../assets/blog/59.jpg";
import image60 from "../assets/blog/60.jpg";
import image61 from "../assets/blog/61.jpg";
import image62 from "../assets/blog/62.jpg";
import image63 from "../assets/blog/63.jpg";
import image64 from "../assets/blog/64.jpg";
import image65 from "../assets/blog/65.jpg";
import image66 from "../assets/blog/66.jpg";
import image67 from "../assets/blog/67.jpg";
import image68 from "../assets/blog/68.jpg";
import image69 from "../assets/blog/69.jpg";
import image70 from "../assets/blog/70.jpg";
import talosBareMetal from "../assets/blog/talos-bare-metal.jpg";
import type { ImageMetadata } from "astro";

// Map image filenames to imported images
export const blogImages: Record<string, ImageMetadata> = {
	"1.jpg": image1,
	"2.jpg": image2,
	"3.jpg": image3,
	"4.jpg": image4,
	"5.jpg": image5,
	"6.jpg": image6,
	"7.jpg": image7,
	"8.png": image8,
	"9.png": image9,
	"10.jpg": image10,
	"11.jpg": image11,
	"12.jpg": image12,
	"13.jpg": image13,
	"14.jpg": image14,
	"15.jpg": image15,
	"16.jpg": image16,
	"17.jpg": image17,
	"18.jpg": image18,
	"19.jpg": image19,
	"20.jpg": image20,
	"21.jpg": image21,
	"22.jpg": image22,
	"23.jpg": image23,
	"24.jpg": image24,
	"25.jpg": image25,
	"26.jpg": image26,
	"27.jpg": image27,
	"28.jpg": image28,
	"29.jpg": image29,
	"30.jpg": image30,
	"31.jpg": image31,
	"32.jpg": image32,
	"33.jpg": image33,
	"34.jpg": image34,
	"35.jpg": image35,
	"36.jpg": image36,
	"37.jpg": image37,
	"38.jpg": image38,
	"39.jpg": image39,
	"40.jpg": image40,
	"41.jpg": image41,
	"42.jpg": image42,
	"43.jpg": image43,
	"44.jpg": image44,
	"45.jpg": image45,
	"46.jpg": image46,
	"47.jpg": image47,
	"48.jpg": image48,
	"49.jpg": image49,
	"50.jpg": image50,
	"51.jpg": image51,
	"52.jpg": image52,
	"53.jpg": image53,
	"54.jpg": image54,
	"55.jpg": image55,
	"56.jpg": image56,
	"57.jpg": image57,
	"58.jpg": image58,
	"59.jpg": image59,
	"60.jpg": image60,
	"61.jpg": image61,
	"62.jpg": image62,
	"63.jpg": image63,
	"64.jpg": image64,
	"65.jpg": image65,
	"66.jpg": image66,
	"67.jpg": image67,
	"68.jpg": image68,
	"69.jpg": image69,
	"70.jpg": image70,
	"talos-bare-metal.jpg": talosBareMetal,
};

// Helper function to get image by filename
export function getBlogImage(
	filename: string | undefined
): ImageMetadata | undefined {
	if (!filename) return undefined;
	return blogImages[filename];
}
