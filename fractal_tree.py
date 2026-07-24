#!/usr/bin/env python3
"""3D Fractal Tree — Generative L-System with Recursive Branching"""

import numpy as np
from matplotlib import pyplot as plt
from matplotlib import animation
from mpl_toolkits.mplot3d import Axes3D
import colorsys

def hsv_to_rgb(h, s, v):
    return colorsys.hsv_to_rgb(h, s, v)

def rotate_vector(v, axis, angle):
    """Rotate vector v around axis by angle (radians) using Rodrigues formula."""
    axis = axis / np.linalg.norm(axis)
    cos_a = np.cos(angle)
    sin_a = np.sin(angle)
    return v * cos_a + np.cross(axis, v) * sin_a + axis * np.dot(axis, v) * (1 - cos_a)


class FractalTree3D:
    def __init__(self, depth=7, branch_angle=np.pi / 6, twist_angle=np.pi / 4, scale=0.7):
        self.depth = depth
        self.branch_angle = branch_angle
        self.twist_angle = twist_angle
        self.scale = scale
        self.branches = []

    def _grow(self, origin, direction, length, thickness, depth):
        if depth == 0:
            return

        end = origin + direction * length
        self.branches.append((origin, end, thickness, depth))

        angle = self.branch_angle * (1 + 0.2 * np.random.randn())
        twist = self.twist_angle * np.random.uniform(0.8, 1.2)

        for i in range(2):
            rot_axis = rotate_vector(direction, np.array([0, 0, 1]), twist + i * np.pi)
            if np.linalg.norm(rot_axis) < 1e-8:
                rot_axis = np.array([1, 0, 0]) if i == 0 else np.array([0, 1, 0])
            new_dir = rotate_vector(direction, rot_axis, angle)
            new_len = length * self.scale * np.random.uniform(0.85, 0.95)
            new_thick = thickness * self.scale * 0.8

            self._grow(end, new_dir, new_len, new_thick, depth - 1)

    def grow(self):
        self.branches = []
        self._grow(
            origin=np.array([0, 0, 0]),
            direction=np.array([0, 1, 0]),
            length=2.0,
            thickness=0.3,
            depth=self.depth,
        )
        return self

    def plot(self, ax, frame=0, max_frames=100):
        progress = frame / max_frames
        total = len(self.branches)
        visible = int(total * progress)

        for i, (start, end, thickness, depth) in enumerate(self.branches[:visible]):
            hue = 0.08 + depth * 0.04
            saturation = 0.5 + depth * 0.05
            value = 0.4 + (1 - depth / self.depth) * 0.6
            color = hsv_to_rgb(hue, saturation, value)
            linewidth = max(0.5, thickness * 4)

            ax.plot(
                [start[0], end[0]],
                [start[1], end[1]],
                [start[2], end[2]],
                color=color,
                linewidth=linewidth,
                alpha=min(1, progress * 1.5),
            )

        ax.set_xlim(-3, 3)
        ax.set_ylim(0, 4)
        ax.set_zlim(-3, 3)
        ax.set_facecolor('#080c14')
        ax.xaxis.pane.fill = False
        ax.yaxis.pane.fill = False
        ax.zaxis.pane.fill = False
        ax.xaxis.pane.set_edgecolor('none')
        ax.yaxis.pane.set_edgecolor('none')
        ax.zaxis.pane.set_edgecolor('none')
        ax.grid(False)
        ax.set_xticks([])
        ax.set_yticks([])
        ax.set_zticks([])

        if frame == 0:
            ax.view_init(elev=25, azim=45)
        else:
            ax.view_init(elev=25, azim=45 + frame * 0.5)

        return ax


def animate_tree(depth=7, frames=200, interval=50, save=False):
    tree = FractalTree3D(depth=depth).grow()

    fig = plt.figure(figsize=(12, 10), facecolor='#080c14')
    ax = fig.add_subplot(111, projection='3d', facecolor='#080c14')

    def update(frame):
        ax.clear()
        tree.plot(ax, frame=frame, max_frames=frames)
        ax.set_title(f'3D Fractal Tree — Growing... depth={depth}',
                      color='#e2e8f0', fontsize=14, fontweight='bold', pad=20)
        return ax,

    ani = animation.FuncAnimation(fig, update, frames=frames, interval=interval, blit=False)

    if save:
        Writer = animation.writers['pillow']
        writer = Writer(fps=20, metadata=dict(artist='Swarm AI'), bitrate=1800)
        ani.save('fractal_tree.gif', writer=writer)
        print("Saved fractal_tree.gif")

    plt.show()
    return ani


def static_tree(depth=8):
    tree = FractalTree3D(depth=depth, branch_angle=np.pi / 5, scale=0.68).grow()

    fig = plt.figure(figsize=(14, 10), facecolor='#080c14')
    ax = fig.add_subplot(111, projection='3d', facecolor='#080c14')

    for start, end, thickness, depth_level in tree.branches:
        hue = 0.06 + depth_level * 0.04
        sat = 0.6 + depth_level * 0.03
        val = 0.3 + (1 - depth_level / depth) * 0.7
        color = hsv_to_rgb(hue, sat, val)
        lw = max(0.5, thickness * 5)
        ax.plot(
            [start[0], end[0]], [start[1], end[1]], [start[2], end[2]],
            color=color, linewidth=lw, alpha=0.9,
        )

    ax.set_xlim(-4, 4)
    ax.set_ylim(0, 5)
    ax.set_zlim(-4, 4)
    ax.set_facecolor('#080c14')
    ax.xaxis.pane.fill = False
    ax.yaxis.pane.fill = False
    ax.zaxis.pane.fill = False
    ax.grid(False)
    ax.set_xticks([])
    ax.set_yticks([])
    ax.set_zticks([])

    ax.view_init(elev=20, azim=30)
    ax.set_title('3D Fractal Tree', color='#e2e8f0', fontsize=16, fontweight='bold', pad=20)

    plt.tight_layout()
    plt.show()


if __name__ == '__main__':
    import sys

    if len(sys.argv) > 1 and sys.argv[1] == 'static':
        static_tree(depth=int(sys.argv[2]) if len(sys.argv) > 2 else 8)
    else:
        depth = int(sys.argv[1]) if len(sys.argv) > 1 else 7
        animate_tree(depth=depth, frames=200, interval=40)
